import { randomUUID, createHash } from 'node:crypto';
import { config } from '../config';
import { AppError } from '../errors';
import { documentExecutionService } from '../execution';
import { logger } from '../logger';
import type { ToolName } from '../pipeline/options';
import { consumeStagedJobSecrets, extractJobSecrets, purgeJobSecrets, stageJobSecrets } from '../pipeline/secrets';
import type { JobRecord } from '../pipeline/types';
import { storage } from '../storage';
import { sanitizeFilename } from '../utils/files';
import { claim, dispatchTick, durable, finish, getOperation, leaseMs, lookupReplay, ownerToken, renew, reserve, type Operation } from './ledger';

let poll: NodeJS.Timeout | undefined;
let polling: Promise<void> | undefined;
export function startDispatch(enqueue: (id: string) => Promise<void>): void {
  if (!durable || poll) return;
  const tick = () => {
    if (polling) return;
    polling = dispatchTick(enqueue).catch(() => logger.error('operations.dispatch.error')).finally(() => { polling = undefined; });
  };
  poll = setInterval(tick, 1000);
  poll.unref();
  tick();
}
export async function stopDispatch(): Promise<void> {
  clearInterval(poll);
  poll = undefined;
  await polling;
}

export function visibleJob(op: Operation): JobRecord | undefined {
  if (!op.payload.job || op.payload.deleted || op.expires_at.getTime() <= Date.now()) return;
  return { ...op.payload.job, status: op.state };
}

export async function submitJob(input: {
  tool: ToolName; files: Express.Multer.File[]; options: unknown; ownerUserId?: string;
  subject: string; fingerprint: string; key?: string; replayProof?: string;
}): Promise<{ record: JobRecord; ownerToken: string }> {
  const scope = 'async:' + input.tool;
  const existing = await lookupReplay({ ...input, scope });
  if (existing) {
    const record = visibleJob(existing);
    if (!record) throw new AppError('Operation expired.', 410, 'REPLAY_EXPIRED');
    return { record, ownerToken: ownerToken(existing.id) };
  }
  const id = randomUUID();
  const token = ownerToken(id);
  const now = Date.now();
  const ttl = config.jobTtlSeconds * 1000;
  const { scrubbedOptions, secrets } = extractJobSecrets(input.options);
  const inputs = input.files.map((file, i) => ({
    key: `inputs/${id}/${i}.bin`, name: sanitizeFilename(file.originalname), mime: file.mimetype, size: file.buffer.length,
  }));
  const job: JobRecord = {
    id, tool: input.tool, status: 'queued', ownerHash: createHash('sha256').update(token).digest('hex'),
    ownerUserId: input.ownerUserId, options: scrubbedOptions, inputs, createdAt: now, updatedAt: now, expiresAt: now + ttl
  };
  let submitted = false;
  try {
    for (const [i, file] of input.files.entries()) await storage.put(inputs[i].key, file.buffer, file.mimetype);
    await stageJobSecrets(id, input.tool, secrets, ttl);
    submitted = true;
    const { op, created } = await reserve({
      ...input, id, scope: 'async:' + input.tool, kind: 'async', bytes: inputs.reduce((n, f) => n + f.size, 0),
      payload: { job, secretRequired: Boolean(secrets) }
    });
    if (!created) {
      await storage.deletePrefix('inputs/' + id);
      await purgeJobSecrets(id);
    }
    const record = visibleJob(op);
    if (!record) throw new AppError('Operation expired.', 410, 'REPLAY_EXPIRED');
    return { record, ownerToken: ownerToken(op.id) };
  } catch (error) {
    // A lost COMMIT reply is ambiguous. Preserve this candidate's inputs until TTL cleanup.
    if (!submitted || error instanceof AppError) {
      await storage.deletePrefix('inputs/' + id).catch(() => logger.warn('operations.input.cleanup', { jobId: id }));
      await purgeJobSecrets(id);
    }
    throw error;
  }
}

export async function processDurableJob(id: string): Promise<boolean> {
  if (!durable) return false;
  const op = await claim(id);
  if (!op) return Boolean(await getOperation(id));
  const job = op.payload.job!;
  const attempt = op.attempt!;
  const controller = new AbortController();
  let renewing = false;
  const timer = setInterval(async () => {
    if (renewing) return;
    renewing = true;
    try { if (!await renew(id, attempt)) controller.abort(); }
    catch { controller.abort(); }
    finally { renewing = false; }
  }, Math.min(2000, Math.floor(leaseMs() / 3)));
  timer.unref();
  const outputKey = `outputs/${id}/${attempt}.bin`;
  let publicationStarted = false;
  let settled = false;
  try {
    const secrets = await consumeStagedJobSecrets(id, job.tool);
    if (op.payload.secretRequired && !secrets) throw new AppError('PDF password expired. Submit a new job.', 422, 'JOB_SECRET_EXPIRED');
    const files = [];
    for (const f of job.inputs) files.push({ originalname: f.name, mimetype: f.mime, buffer: await storage.getBuffer(f.key) });
    const { output, meta } = await documentExecutionService.executeFile({
      executionId: attempt, subjectKey: op.subject_key,
      operation: job.tool, files, options: job.options, secrets, signal: controller.signal
    });
    await storage.put(outputKey, output.data, output.mime);
    const done: JobRecord = { ...job, status: 'completed', updatedAt: Date.now(), meta, output: { key: outputKey, name: output.name, mime: output.mime, size: output.data.length } };
    publicationStarted = true;
    settled = await finish(op, 'completed', { job: done });
    if (!settled) await storage.deleteKeys([outputKey]);
  } catch (err) {
    // If publication was attempted, reconciliation determines the result of any ambiguous commit.
    if (publicationStarted) throw err;
    const error = err instanceof AppError ? { code: err.code, message: 'Document processing failed.' } :
      { code: 'INTERNAL_ERROR', message: 'Document processing failed.' };
    settled = await finish(op, 'failed', { job: { ...job, status: 'failed', updatedAt: Date.now(), error } });
    await storage.deleteKeys([outputKey]).catch(() => logger.warn('operations.output.cleanup', { jobId: id }));
  } finally {
    clearInterval(timer);
    if (settled) {
      await storage.deletePrefix('inputs/' + id).catch(() => logger.warn('operations.input.cleanup', { jobId: id }));
      await purgeJobSecrets(id);
    }
  }
  return true;
}
