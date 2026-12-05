import { execFile, type ChildProcess } from 'node:child_process';

/**
 * Checks whether an OS process ID is currently alive on Windows or POSIX.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function waitForChildExit(child: ChildProcess, maxWaitMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', done);
      child.off('close', done);
      resolve();
    };
    const timer = setTimeout(done, maxWaitMs);
    timer.unref();
    child.once('exit', done);
    child.once('close', done);
  });
}

function taskkillTreeWindows(pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    execFile(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 4_000 },
      () => resolve(),
    );
  });
}

/**
 * Hard-terminates a child process AND its entire descendant process tree:
 * - Windows: `taskkill /PID <pid> /T /F` + `child.kill('SIGKILL')`
 * - Linux/POSIX: `process.kill(-pid, 'SIGKILL')` (process group kill on detached child) + `child.kill('SIGKILL')`
 * Waits for OS process exit so file handles on per-job working directories are released before cleanup.
 */
export async function terminateProcessTree(child: ChildProcess | undefined): Promise<void> {
  if (!child) return;
  const pid = child.pid;
  if (!pid || (child.exitCode !== null || child.signalCode !== null)) {
    return;
  }

  child.ref();
  const exitPromise = waitForChildExit(child, 3_500);

  if (process.platform === 'win32') {
    await taskkillTreeWindows(pid);
    try {
      child.kill('SIGKILL');
    } catch {
      /* already exited */
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* group already exited */
    }
    try {
      child.kill('SIGKILL');
    } catch {
      /* already exited */
    }
  }

  await exitPromise;
}
