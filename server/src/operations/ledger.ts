import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { config } from '../config';
import { AppError } from '../errors';
import { logger } from '../logger';
import type { JobRecord } from '../pipeline/types';

type State = 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled';
type Payload = { job?: JobRecord; secretRequired?: boolean; replayKey?: string; deleted?: boolean };
export type Operation = {
  id: string; subject_key: string; period: string; scope: string; fingerprint: string;
  bytes: string; kind: 'sync' | 'async'; state: State; attempts: number; attempt: string | null;
  payload: Payload; expires_at: Date;
};
type Reservation = {
  id: string; subject: string; scope: string; key?: string; fingerprint: string;
  bytes: number; kind: 'sync' | 'async'; payload: Payload; replayProof?: string;
};
const pool = config.databaseUrl ? new Pool({ connectionString: config.databaseUrl, max: 5 }) : undefined;
pool?.on('error', () => logger.error('operations.connection.error'));
export const durable = Boolean(pool);
const replaySecret = process.env.OPERATION_REPLAY_KEY ?? '';
export const leaseMs = () => 4 * config.jobTimeoutMs + 60_000;

export function ownerToken(id: string): string {
  if (!/^[a-f\d]{64}$/i.test(replaySecret)) throw new Error('Configure a 32-byte hex OPERATION_REPLAY_KEY.');
  return createHmac('sha256', Buffer.from(replaySecret, 'hex')).update('pdfly/owner/v1/' + id).digest('base64url');
}

export async function verifyOperations(): Promise<void> {
  if (!pool) {
    if (config.isProduction || !config.workerInline || config.queueDriver === 'redis') {
      throw new Error('Distributed and production accounting require DATABASE_URL.');
    }
    return;
  }
  if (config.isProduction && config.queueDriver !== 'redis') {
    throw new Error('Production operations require QUEUE_DRIVER=redis.');
  }
  ownerToken('startup');
  await pool.query('SELECT o.id, d.operation_id FROM pdfly_operations o LEFT JOIN pdfly_dispatch d ON d.operation_id=o.id LIMIT 0');
}
export async function closeOperations(): Promise<void> { await pool?.end(); }

async function transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally { client.release(); }
}

function authorizeReplay(op: Operation, input: Pick<Reservation, 'subject' | 'fingerprint' | 'replayProof'>): void {
  if (!input.subject.startsWith('user:')) {
    const actual = Buffer.from(input.replayProof ?? '');
    const expected = Buffer.from(ownerToken(op.id));
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new AppError('Anonymous replay requires the original operation token.', 403, 'REPLAY_AUTH_REQUIRED');
    }
  }
  if (op.fingerprint !== input.fingerprint) throw new AppError('Idempotency key payload differs.', 409, 'IDEMPOTENCY_CONFLICT');
  if (op.payload.deleted || op.expires_at.getTime() <= Date.now()) throw new AppError('Operation expired.', 410, 'REPLAY_EXPIRED');
}

export async function lookupReplay(input: Pick<Reservation, 'subject' | 'scope' | 'key' | 'fingerprint' | 'replayProof'>): Promise<Operation | undefined> {
  if (!input.key) return;
  const hash = createHash('sha256').update(input.key).digest('hex');
  const row = (await pool!.query<Operation>('SELECT * FROM pdfly_operations WHERE subject_key=$1 AND scope=$2 AND idem_hash=$3', [input.subject, input.scope, hash])).rows[0];
  if (row) authorizeReplay(row, input);
  return row;
}

export async function reserve(input: Reservation): Promise<{ op: Operation; created: boolean }> {
  const hash = input.key ? createHash('sha256').update(input.key).digest('hex') : null;
  return transaction(async client => {
    // Serialize submissions for this subject, including duplicate lookup at the quota boundary.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [input.subject]);
    if (hash) {
      const old = await client.query<Operation>('SELECT * FROM pdfly_operations WHERE subject_key=$1 AND scope=$2 AND idem_hash=$3', [input.subject, input.scope, hash]);
      if (old.rows[0]) {
        authorizeReplay(old.rows[0], input);
        return { op: old.rows[0], created: false };
      }
    }
    const asyncJob = input.kind === 'async';
    if (asyncJob) {
      await client.query('SELECT pg_advisory_xact_lock(5005, 1)');
      const pending = await client.query("SELECT count(*) AS n FROM pdfly_operations WHERE kind='async' AND settled_at IS NULL");
      if (Number(pending.rows[0].n) >= config.maxQueuedJobs) throw new AppError('Queue is full.', 503, 'QUEUE_FULL');
    }
    const period = new Date().toISOString().slice(0, 7);
    const quota = await client.query(`INSERT INTO pdfly_usage(subject_key,period,jobs,bytes,updated_at)
      SELECT $1,$2,1,$3::bigint,$4::bigint WHERE $5::int >= 1 AND $3::bigint <= $6::bigint
      ON CONFLICT(subject_key,period) DO UPDATE SET jobs=pdfly_usage.jobs+1,bytes=pdfly_usage.bytes+EXCLUDED.bytes,updated_at=EXCLUDED.updated_at
      WHERE pdfly_usage.jobs < $5 AND pdfly_usage.bytes+EXCLUDED.bytes <= $6 RETURNING jobs`,
      [input.subject, period, input.bytes, Date.now(), config.freeMonthlyJobQuota, config.freeMonthlyBytesQuota]);
    if (!quota.rowCount) throw new AppError('Monthly usage limit reached.', 429, 'QUOTA_EXCEEDED');
    const row = await client.query<Operation>(`INSERT INTO pdfly_operations(id,subject_key,period,scope,idem_hash,fingerprint,bytes,kind,state,payload,expires_at,attempt,attempts,lease_until)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`, [
      input.id, input.subject, period, input.scope, hash, input.fingerprint, input.bytes, input.kind,
      asyncJob ? 'queued' : 'processing', input.payload, new Date(Date.now() + (asyncJob ? config.jobTtlSeconds * 1000 : Math.max(leaseMs(), 900_000))),
      asyncJob ? null : randomUUID(), asyncJob ? 0 : 1, asyncJob ? null : new Date(Date.now() + leaseMs()),
    ]);
    if (asyncJob) await client.query('INSERT INTO pdfly_dispatch(operation_id) VALUES($1)', [input.id]);
    return { op: row.rows[0], created: true };
  });
}

export async function getOperation(id: string): Promise<Operation | undefined> {
  return (await pool!.query<Operation>('SELECT * FROM pdfly_operations WHERE id=$1', [id])).rows[0];
}

export async function claim(id: string): Promise<Operation | undefined> {
  return transaction(async c => {
    const row = await c.query<Operation>(`UPDATE pdfly_operations SET state='processing', attempt=$2,attempts=attempts+1,
      lease_until=now()+$3::bigint*interval '1 millisecond', updated_at=now()
      WHERE id=$1 AND kind='async' AND state='queued' AND expires_at>now() RETURNING *`, [id, randomUUID(), leaseMs()]);
    if (row.rowCount) await c.query('DELETE FROM pdfly_dispatch WHERE operation_id=$1', [id]);
    return row.rows[0];
  });
}

export async function renew(id: string, attempt: string): Promise<boolean> {
  const result = await pool!.query(`UPDATE pdfly_operations SET lease_until=now()+$3::bigint*interval '1 millisecond'
    WHERE id=$1 AND attempt=$2 AND lease_until>now() AND expires_at>now() AND state='processing'`, [id, attempt, leaseMs()]);
  return Boolean(result.rowCount);
}

async function settleLocked(c: PoolClient, op: Operation, state: State, patch: Payload) {
  if (state !== 'completed') {
    const refund = await c.query(`UPDATE pdfly_usage SET jobs=jobs-1,bytes=bytes-$3,updated_at=$4
      WHERE subject_key=$1 AND period=$2 AND jobs>=1 AND bytes>=$3 RETURNING jobs`, [op.subject_key, op.period, op.bytes, Date.now()]);
    if (!refund.rowCount) throw new Error('Reservation aggregate mismatch');
  }
  await c.query(`UPDATE pdfly_operations SET state=$2,payload=payload || $3::jsonb,settled_at=now(),
    updated_at=now(),attempt=NULL,lease_until=NULL,expires_at=CASE WHEN kind='sync' THEN now()+interval '15 minutes' ELSE expires_at END WHERE id=$1`, [op.id, state, JSON.stringify(patch)]);
  await c.query('DELETE FROM pdfly_dispatch WHERE operation_id=$1', [op.id]);
}

export async function finish(op: Operation, state: 'completed' | 'failed', patch: Payload): Promise<boolean> {
  return transaction(async c => {
    const locked = await c.query<Operation>(`SELECT * FROM pdfly_operations WHERE id=$1 AND state='processing'
      AND attempt=$2 AND lease_until>now() AND expires_at>now() FOR UPDATE`, [op.id, op.attempt]);
    if (!locked.rows[0]) return false;
    await settleLocked(c, locked.rows[0], state, patch);
    return true;
  });
}

export async function cancel(id: string): Promise<void> {
  await transaction(async c => {
    const op = (await c.query<Operation>('SELECT * FROM pdfly_operations WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!op || op.payload.deleted) return;
    if (op.state === 'queued' || op.state === 'processing') await settleLocked(c, op, 'cancelled', { deleted: true });
    else await c.query(`UPDATE pdfly_operations SET payload=payload || '{"deleted":true}'::jsonb WHERE id=$1`, [id]);
  });
}

export async function dispatchTick(enqueue: (id: string) => Promise<void>): Promise<void> {
  await transaction(async c => {
    const lost = await c.query<Operation>(`SELECT o.* FROM pdfly_operations o WHERE
      (o.state IN ('queued','processing') AND o.expires_at<=now()) OR
      (o.state='processing' AND o.lease_until<=now()) OR
      (o.state='queued' AND EXISTS(SELECT 1 FROM pdfly_dispatch d WHERE d.operation_id=o.id AND d.sends>=8 AND d.available_at<=now()))
      ORDER BY o.updated_at LIMIT 16 FOR UPDATE OF o SKIP LOCKED`);
    for (const op of lost.rows) {
      if (op.kind === 'async' && op.state === 'processing' && op.attempts < 3 && !op.payload.secretRequired && op.expires_at.getTime() > Date.now()) {
        await c.query("UPDATE pdfly_operations SET state='queued',attempt=NULL,lease_until=NULL,updated_at=now() WHERE id=$1", [op.id]);
        await c.query('INSERT INTO pdfly_dispatch(operation_id) VALUES($1) ON CONFLICT DO NOTHING', [op.id]);
      } else {
        const job = op.payload.job;
        await settleLocked(c, op, 'failed', job ? { job: { ...job, status: 'failed', error: { code: 'OPERATION_ABANDONED', message: 'Processing could not be completed.' } } } : {});
      }
    }
    await c.query(`DELETE FROM pdfly_operations WHERE id IN (SELECT id FROM pdfly_operations
      WHERE settled_at IS NOT NULL AND expires_at<=now() ORDER BY expires_at LIMIT 64 FOR UPDATE SKIP LOCKED)`);
  });
  const due = await pool!.query<{ operation_id: string }>(`WITH due AS (
    SELECT operation_id FROM pdfly_dispatch WHERE available_at<=now() AND sends<8 ORDER BY available_at LIMIT 8 FOR UPDATE SKIP LOCKED)
    UPDATE pdfly_dispatch d SET sends=sends+1,available_at=now()+
      LEAST(120,5*(1<<d.sends))*interval '1 second' FROM due WHERE d.operation_id=due.operation_id RETURNING d.operation_id`);
  for (const row of due.rows) {
    try { await enqueue(row.operation_id); }
    catch { logger.warn('operations.dispatch.retry', { jobId: row.operation_id }); }
  }
}
