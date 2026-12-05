import { Pool } from 'pg';
import { config } from '../config';
import type { AccountStore, Session, UsageRecord, User } from './types';

function usageKey(key: string, period: string): string {
  return `${period}:${key}`;
}

class MemoryAccountStore implements AccountStore {
  private readonly users = new Map<string, User>();
  private readonly emails = new Map<string, string>();
  private readonly sessions = new Map<string, Session>();
  private readonly usage = new Map<string, UsageRecord>();

  async init(): Promise<void> {}

  async healthCheck(): Promise<boolean> {
    return true;
  }

  async createUser(user: User): Promise<User> {
    if (this.emails.has(user.email)) throw new Error('EMAIL_TAKEN');
    this.users.set(user.id, { ...user });
    this.emails.set(user.email, user.id);
    return { ...user };
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const id = this.emails.get(email);
    return id ? this.users.get(id) ?? null : null;
  }

  async getUserById(id: string): Promise<User | null> {
    return this.users.get(id) ?? null;
  }

  async createSession(session: Session): Promise<void> {
    this.sessions.set(session.tokenHash, { ...session });
  }

  async getSession(tokenHash: string): Promise<Session | null> {
    return this.sessions.get(tokenHash) ?? null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    this.sessions.delete(tokenHash);
  }

  async getUsage(key: string, period: string): Promise<UsageRecord | null> {
    return this.usage.get(usageKey(key, period)) ?? null;
  }

  async addUsage(
    key: string,
    period: string,
    jobs: number,
    bytes: number,
  ): Promise<UsageRecord> {
    const mapKey = usageKey(key, period);
    const current = this.usage.get(mapKey) ?? {
      key,
      period,
      jobs: 0,
      bytes: 0,
      updatedAt: 0,
    };
    const updated = {
      ...current,
      jobs: current.jobs + jobs,
      bytes: current.bytes + bytes,
      updatedAt: Date.now(),
    };
    this.usage.set(mapKey, updated);
    return { ...updated };
  }

  async reserveUsage(
    key: string,
    period: string,
    jobs: number,
    bytes: number,
    maxJobs: number,
    maxBytes: number,
  ): Promise<{ reserved: boolean; record: UsageRecord }> {
    const mapKey = usageKey(key, period);
    const current = this.usage.get(mapKey) ?? {
      key,
      period,
      jobs: 0,
      bytes: 0,
      updatedAt: 0,
    };
    if (current.jobs + jobs > maxJobs || current.bytes + bytes > maxBytes) {
      return { reserved: false, record: { ...current } };
    }
    const updated: UsageRecord = {
      ...current,
      jobs: current.jobs + jobs,
      bytes: current.bytes + bytes,
      updatedAt: Date.now(),
    };
    this.usage.set(mapKey, updated);
    return { reserved: true, record: { ...updated } };
  }

  async releaseUsage(
    key: string,
    period: string,
    jobs: number,
    bytes: number,
  ): Promise<UsageRecord> {
    const mapKey = usageKey(key, period);
    const current = this.usage.get(mapKey);
    if (!current) {
      return { key, period, jobs: 0, bytes: 0, updatedAt: Date.now() };
    }
    const updated: UsageRecord = {
      ...current,
      jobs: Math.max(0, current.jobs - jobs),
      bytes: Math.max(0, current.bytes - bytes),
      updatedAt: Date.now(),
    };
    this.usage.set(mapKey, updated);
    return { ...updated };
  }

  async close(): Promise<void> {}
}

class PostgresAccountStore implements AccountStore {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 5 });
    this.pool.on('error', () => undefined);
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS pdfly_users (
        id UUID PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT 'free',
        created_at BIGINT NOT NULL
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS pdfly_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES pdfly_users(id) ON DELETE CASCADE,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS pdfly_usage (
        subject_key TEXT NOT NULL,
        period TEXT NOT NULL,
        jobs INTEGER NOT NULL DEFAULT 0,
        bytes BIGINT NOT NULL DEFAULT 0,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (subject_key, period)
      )
    `);
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async createUser(user: User): Promise<User> {
    try {
      await this.pool.query(
        `INSERT INTO pdfly_users (id, email, password_hash, plan, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [user.id, user.email, user.passwordHash, user.plan, user.createdAt],
      );
      return user;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
        throw new Error('EMAIL_TAKEN');
      }
      throw error;
    }
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const result = await this.pool.query(
      `SELECT id, email, password_hash, plan, created_at FROM pdfly_users WHERE email = $1`,
      [email],
    );
    return result.rowCount ? mapUser(result.rows[0]) : null;
  }

  async getUserById(id: string): Promise<User | null> {
    const result = await this.pool.query(
      `SELECT id, email, password_hash, plan, created_at FROM pdfly_users WHERE id = $1`,
      [id],
    );
    return result.rowCount ? mapUser(result.rows[0]) : null;
  }

  async createSession(session: Session): Promise<void> {
    await this.pool.query(
      `INSERT INTO pdfly_sessions (token_hash, user_id, created_at, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [session.tokenHash, session.userId, session.createdAt, session.expiresAt],
    );
  }

  async getSession(tokenHash: string): Promise<Session | null> {
    const result = await this.pool.query(
      `SELECT token_hash, user_id, created_at, expires_at FROM pdfly_sessions WHERE token_hash = $1`,
      [tokenHash],
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    return {
      tokenHash: row.token_hash,
      userId: row.user_id,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    };
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.pool.query(`DELETE FROM pdfly_sessions WHERE token_hash = $1`, [tokenHash]);
  }

  async getUsage(key: string, period: string): Promise<UsageRecord | null> {
    const result = await this.pool.query(
      `SELECT subject_key, period, jobs, bytes, updated_at FROM pdfly_usage
       WHERE subject_key = $1 AND period = $2`,
      [key, period],
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    return {
      key: row.subject_key,
      period: row.period,
      jobs: Number(row.jobs),
      bytes: Number(row.bytes),
      updatedAt: Number(row.updated_at),
    };
  }

  async addUsage(
    key: string,
    period: string,
    jobs: number,
    bytes: number,
  ): Promise<UsageRecord> {
    const updatedAt = Date.now();
    const result = await this.pool.query(
      `INSERT INTO pdfly_usage (subject_key, period, jobs, bytes, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (subject_key, period) DO UPDATE SET
         jobs = pdfly_usage.jobs + EXCLUDED.jobs,
         bytes = pdfly_usage.bytes + EXCLUDED.bytes,
         updated_at = EXCLUDED.updated_at
       RETURNING subject_key, period, jobs, bytes, updated_at`,
      [key, period, jobs, bytes, updatedAt],
    );
    const row = result.rows[0];
    return {
      key: row.subject_key,
      period: row.period,
      jobs: Number(row.jobs),
      bytes: Number(row.bytes),
      updatedAt: Number(row.updated_at),
    };
  }

  async reserveUsage(
    key: string,
    period: string,
    jobs: number,
    bytes: number,
    maxJobs: number,
    maxBytes: number,
  ): Promise<{ reserved: boolean; record: UsageRecord }> {
    const updatedAt = Date.now();
    const result = await this.pool.query(
      `INSERT INTO pdfly_usage (subject_key, period, jobs, bytes, updated_at)
       SELECT $1, $2, $3::integer, $4::bigint, $5::bigint
       WHERE $3::integer <= $6::integer AND $4::bigint <= $7::bigint
       ON CONFLICT (subject_key, period) DO UPDATE SET
         jobs = pdfly_usage.jobs + EXCLUDED.jobs,
         bytes = pdfly_usage.bytes + EXCLUDED.bytes,
         updated_at = EXCLUDED.updated_at
       WHERE pdfly_usage.jobs + EXCLUDED.jobs <= $6::integer
         AND pdfly_usage.bytes + EXCLUDED.bytes <= $7::bigint
       RETURNING subject_key, period, jobs, bytes, updated_at`,
      [key, period, jobs, bytes, updatedAt, maxJobs, maxBytes],
    );
    if (!result.rowCount) {
      const existing = (await this.getUsage(key, period)) ?? {
        key,
        period,
        jobs: 0,
        bytes: 0,
        updatedAt,
      };
      return { reserved: false, record: existing };
    }
    const row = result.rows[0];
    return {
      reserved: true,
      record: {
        key: row.subject_key,
        period: row.period,
        jobs: Number(row.jobs),
        bytes: Number(row.bytes),
        updatedAt: Number(row.updated_at),
      },
    };
  }

  async releaseUsage(
    key: string,
    period: string,
    jobs: number,
    bytes: number,
  ): Promise<UsageRecord> {
    const updatedAt = Date.now();
    const result = await this.pool.query(
      `UPDATE pdfly_usage
       SET jobs = GREATEST(0, jobs - $3::integer),
           bytes = GREATEST(0, bytes - $4::bigint),
           updated_at = $5::bigint
       WHERE subject_key = $1 AND period = $2
       RETURNING subject_key, period, jobs, bytes, updated_at`,
      [key, period, jobs, bytes, updatedAt],
    );
    if (!result.rowCount) {
      return { key, period, jobs: 0, bytes: 0, updatedAt };
    }
    const row = result.rows[0];
    return {
      key: row.subject_key,
      period: row.period,
      jobs: Number(row.jobs),
      bytes: Number(row.bytes),
      updatedAt: Number(row.updated_at),
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

function mapUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    email: String(row.email),
    passwordHash: String(row.password_hash),
    plan: row.plan === 'free' ? 'free' : 'free',
    createdAt: Number(row.created_at),
  };
}

export function createAccountStore(): AccountStore {
  if (config.databaseUrl) return new PostgresAccountStore(config.databaseUrl);
  return new MemoryAccountStore();
}

export const accountStore = createAccountStore();
