import { describe, expect, it } from 'vitest';
import { JobQueue } from '../src/utils/jobQueue';

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('JobQueue', () => {
  it('limits concurrency and rejects when the queue is full', async () => {
    const queue = new JobQueue(1, 0);
    let release: (() => void) | undefined;
    const first = queue.run('first', () => new Promise<void>((resolve) => {
      release = resolve;
    }));

    await expect(queue.run('second', async () => undefined)).rejects.toMatchObject({
      code: 'QUEUE_FULL',
      status: 503,
    });

    await tick();
    expect(queue.stats()).toMatchObject({ active: 1, queued: 0 });
    release?.();
    await first;
    expect(queue.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it('queues work while a slot is occupied', async () => {
    const queue = new JobQueue(1, 1);
    let release: (() => void) | undefined;
    const first = queue.run('first', () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    const second = queue.run('second', async () => undefined);

    await expect(queue.run('third', async () => undefined)).rejects.toMatchObject({
      code: 'QUEUE_FULL',
    });
    expect(queue.stats()).toMatchObject({ active: 1, queued: 1 });

    await tick();
    release?.();
    await first;
    await second;
    expect(queue.stats()).toMatchObject({ active: 0, queued: 0 });
  });
});
