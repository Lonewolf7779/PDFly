import { config } from '../config';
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
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new AppError(
              'Processing timed out on this file. Try splitting or processing smaller batches.',
              408,
              'JOB_TIMEOUT',
            ),
          );
        }, config.jobTimeoutMs);
      });
      const result = await Promise.race([job(), timeoutPromise]);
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
        errorCode: error instanceof AppError ? error.code : 'INTERNAL_ERROR',
        error: serializeError(error),
      });
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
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
