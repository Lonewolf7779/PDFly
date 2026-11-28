import { AppError } from '../errors';
import { logger, serializeError } from '../logger';

type Waiter = {
  resolve: () => void;
};

export type JobQueueStats = {
  active: number;
  queued: number;
  maxConcurrent: number;
  maxQueued: number;
};

export class JobQueue {
  private active = 0;
  private readonly waiting: Waiter[] = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueued: number,
  ) {}

  stats(): JobQueueStats {
    return {
      active: this.active,
      queued: this.waiting.length,
      maxConcurrent: this.maxConcurrent,
      maxQueued: this.maxQueued,
    };
  }

  async run<T>(name: string, job: () => Promise<T>): Promise<T> {
    const queuedAt = Date.now();
    await this.acquire();
    const waitMs = Date.now() - queuedAt;
    if (waitMs > 1_000) {
      logger.warn('job.queue.wait', { job: name, waitMs });
    }

    const started = process.hrtime.bigint();
    try {
      const result = await job();
      logger.info('job.complete', {
        job: name,
        waitMs,
        durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
      });
      return result;
    } catch (error) {
      logger.error('job.failed', {
        job: name,
        waitMs,
        durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
        error: serializeError(error),
      });
      throw error;
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.waiting.length >= this.maxQueued) {
      return Promise.reject(
        new AppError('The service is busy. Please try again shortly.', 503, 'QUEUE_FULL'),
      );
    }
    return new Promise((resolve) => {
      this.waiting.push({
        resolve: () => {
          this.active += 1;
          resolve();
        },
      });
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiting.shift();
    if (next) next.resolve();
  }
}
