import { Queue, Worker } from 'bullmq';
import type IORedis from 'ioredis';
import { config } from '../config';
import { AppError } from '../errors';
import { logger, serializeError } from '../logger';
import { createRedisConnection } from './redis';

export type JobHandler = (jobId: string) => Promise<void>;

export interface JobQueue {
  enqueue(jobId: string): Promise<void>;
  remove(jobId: string): Promise<void>;
  start(handler: JobHandler): void;
  close(): Promise<void>;
  healthCheck(): Promise<boolean>;
}

const QUEUE_NAME = 'pdfly-jobs';

export class MemoryJobQueue implements JobQueue {
  private readonly pending: string[] = [];
  private active = 0;
  private handler?: JobHandler;
  private closed = false;

  constructor(
    private readonly concurrency: number,
    private readonly maxQueued: number = config.maxQueuedJobs,
  ) {}

  async enqueue(jobId: string): Promise<void> {
    if (this.closed) throw new AppError('Job queue is closed.', 503, 'SERVICE_UNAVAILABLE');
    if (this.pending.length >= this.maxQueued) {
      throw new AppError('The service is busy. Please try again shortly.', 503, 'QUEUE_FULL');
    }
    this.pending.push(jobId);
    this.pump();
  }

  async remove(jobId: string): Promise<void> {
    const idx = this.pending.indexOf(jobId);
    if (idx >= 0) this.pending.splice(idx, 1);
  }

  start(handler: JobHandler): void {
    this.handler = handler;
    this.pump();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pending.length = 0;
  }

  async healthCheck(): Promise<boolean> {
    return !this.closed;
  }

  private pump(): void {
    if (!this.handler || this.closed) return;
    while (this.active < this.concurrency && this.pending.length > 0) {
      const jobId = this.pending.shift();
      if (!jobId) break;
      this.active += 1;
      void this.handler(jobId)
        .catch((error) => {
          logger.error('job.queue.handlerFailed', {
            jobId,
            error: serializeError(error),
          });
        })
        .finally(() => {
          this.active -= 1;
          this.pump();
        });
    }
  }
}

class RedisJobQueue implements JobQueue {
  private readonly queue: Queue;
  private readonly connection: IORedis;
  private worker?: Worker;

  constructor(
    private readonly concurrency: number,
    private readonly maxQueued: number = config.maxQueuedJobs,
  ) {
    this.connection = createRedisConnection();
    this.queue = new Queue(QUEUE_NAME, { connection: this.connection });
  }

  async enqueue(jobId: string): Promise<void> {
    if (this.connection.status !== 'ready') throw new AppError('Queue unavailable.', 503, 'QUEUE_UNAVAILABLE');
    const waiting = await this.queue.getWaitingCount();
    if (waiting >= this.maxQueued) {
      throw new AppError('The service is busy. Please try again shortly.', 503, 'QUEUE_FULL');
    }
    await this.queue.add(
      'process',
      { jobId },
      {
        jobId,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  }

  async remove(jobId: string): Promise<void> {
    const job = await this.queue.getJob(jobId).catch(() => null);
    if (job) {
      await job.remove().catch(() => undefined);
    }
  }

  start(handler: JobHandler): void {
    if (this.worker) return;
    const connection: IORedis = createRedisConnection('worker');
    this.worker = new Worker(
      QUEUE_NAME,
      async (job) => {
        await handler(String(job.data.jobId));
      },
      { connection, concurrency: this.concurrency },
    );
    this.worker.on('failed', (job, error) => {
      logger.error('job.queue.failed', {
        jobId: job?.data?.jobId,
        error: serializeError(error),
      });
    });
    this.worker.on('error', (error) => {
      logger.error('job.queue.error', { error: serializeError(error) });
    });
  }

  async healthCheck(): Promise<boolean> {
    try {
      const result = await this.connection.ping();
      return result === 'PONG';
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.worker?.close();
    await this.queue.close();
    await this.connection.quit().catch(() => this.connection.disconnect());
  }
}

export function createJobQueue(): JobQueue {
  if (config.queueDriver === 'redis') {
    return new RedisJobQueue(config.workerConcurrency, config.maxQueuedJobs);
  }
  if (!config.workerInline) {
    throw new Error('WORKER_INLINE must be true when QUEUE_DRIVER=memory.');
  }
  return new MemoryJobQueue(config.workerConcurrency, config.maxQueuedJobs);
}
