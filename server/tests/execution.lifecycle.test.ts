import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ExecutionSupervisor } from '../src/execution';

it('honours a cancellation delivered synchronously between checkout and IPC dispatch', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pdfly-checkout-'));
  const supervisor = new ExecutionSupervisor(1, 1, root);
  const controller = new AbortController();
  try {
    await expect(supervisor.execute({
      files: [],
      operation: '__test-env-probe',
      signal: controller.signal,
      onWorkerSpawned: () => controller.abort(),
    })).rejects.toMatchObject({ code: 'JOB_CANCELLED' });
    expect(supervisor.stats().active).toBe(0);
    expect((await readdir(root)).filter((name) => name.startsWith('job-'))).toEqual([]);
  } finally {
    await supervisor.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('uses distinct workers and working directories for overlapping requests after warmup', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pdfly-overlap-'));
  const supervisor = new ExecutionSupervisor(2, 1, root);
  const probe = () => supervisor.execute({ files: [], operation: '__test-env-probe' });
  try {
    await probe();
    const controller = new AbortController();
    let firstReady!: (pid: number) => void;
    const occupied = new Promise<number>((resolve) => { firstReady = resolve; });
    const running = supervisor.execute({
      files: [], operation: '__test-hang', signal: controller.signal,
      onWorkerSpawned: ({ workerPid }) => firstReady(workerPid),
    });
    const cancelled = expect(running).rejects.toMatchObject({ code: 'JOB_CANCELLED' });
    try {
      const firstPid = await Promise.race([occupied, running.then(() => { throw new Error('Early exit'); })]);
      const second = await probe();
      expect(second.workerPid).not.toBe(firstPid);
    } finally {
      controller.abort();
      await cancelled;
    }
    expect((await readdir(root)).filter((name) => name.startsWith('job-'))).toEqual([]);
  } finally {
    await supervisor.close();
    await rm(root, { recursive: true, force: true });
  }
});
