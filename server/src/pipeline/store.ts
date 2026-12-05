import type IORedis from 'ioredis';
import { config } from '../config';
import { createRedisConnection } from './redis';
import type { JobRecord, JobStatus } from './types';

export interface JobStore {
  create(record: JobRecord): Promise<void>;
  get(id: string): Promise<JobRecord | null>;
  update(id: string, patch: Partial<JobRecord>): Promise<JobRecord | null>;
  delete(id: string): Promise<void>;
}

const TERMINAL_STATUSES = new Set<JobStatus>(['completed', 'failed', 'cancelled']);

function isTransitionAllowed(from: JobStatus, to: JobStatus | undefined): boolean {
  if (to === 'processing') return from === 'queued';
  if (!to || from === to) return true;
  if (TERMINAL_STATUSES.has(from)) return false;
  if (from === 'queued') {
    return to === 'failed' || to === 'cancelled';
  }
  if (from === 'processing') {
    return to === 'completed' || to === 'failed' || to === 'cancelled';
  }
  return false;
}

export class MemoryJobStore implements JobStore {
  private readonly items = new Map<string, JobRecord>();

  async create(record: JobRecord): Promise<void> {
    this.items.set(record.id, record);
  }

  private lookup(id: string): JobRecord | null {
    const record = this.items.get(id);
    if (!record) return null;
    if (record.expiresAt <= Date.now()) {
      this.items.delete(id);
      return null;
    }
    return record;
  }

  async get(id: string): Promise<JobRecord | null> { return this.lookup(id); }

  async update(id: string, patch: Partial<JobRecord>): Promise<JobRecord | null> {
    const current = this.lookup(id);
    if (!current) return null;
    if (!isTransitionAllowed(current.status, patch.status)) {
      return null;
    }
    const next = { ...current, ...patch, updatedAt: Date.now() };
    this.items.set(id, next);
    return next;
  }

  async delete(id: string): Promise<void> {
    this.items.delete(id);
  }
}

class RedisJobStore implements JobStore {
  constructor(private readonly redis: IORedis) {}

  private key(id: string): string {
    return `pdfly:job:${id}`;
  }

  private ttlSeconds(record: JobRecord): number {
    return Math.max(1, Math.ceil((record.expiresAt - Date.now()) / 1000));
  }

  async create(record: JobRecord): Promise<void> {
    await this.redis.set(
      this.key(record.id),
      JSON.stringify(record),
      'EX',
      this.ttlSeconds(record),
    );
  }

  async get(id: string): Promise<JobRecord | null> {
    const raw = await this.redis.get(this.key(id));
    if (!raw) return null;
    const record = JSON.parse(raw) as JobRecord;
    if (record.expiresAt <= Date.now()) {
      await this.delete(id);
      return null;
    }
    return record;
  }

  async update(id: string, patch: Partial<JobRecord>): Promise<JobRecord | null> {
    const current = await this.get(id);
    if (!current) return null;
    if (!isTransitionAllowed(current.status, patch.status)) {
      return null;
    }
    const next = { ...current, ...patch, updatedAt: Date.now() };
    await this.redis.set(this.key(id), JSON.stringify(next), 'EX', this.ttlSeconds(next));
    return next;
  }

  async delete(id: string): Promise<void> {
    await this.redis.del(this.key(id));
  }
}

export function createJobStore(): JobStore {
  if (config.queueDriver === 'redis') {
    return new RedisJobStore(createRedisConnection());
  }
  return new MemoryJobStore();
}
