import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from '../config';
import { AppError } from '../errors';
import { logger } from '../logger';
import type { JobQueueStats } from '../utils/jobQueue';
import { terminateProcessTree } from './processTree';
import type {
  ExecutionRequest,
  ExecutionResult,
  ParentToWorkerMessage,
  WorkerInputDescriptor,
  WorkerToParentMessage,
} from './types';

const MAX_IPC_MESSAGE_BYTES = 256 * 1024;
const ALLOWED_ENV_KEYS = [
  'PATH',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'TZ',
  'LD_LIBRARY_PATH',
  'FONTCONFIG_PATH',
  'FONTCONFIG_FILE',
] as const;

type ActiveExecution = {
  id: string;
  workDir: string;
  hadSecrets: boolean;
  onProgress?: (info: { grandchildPid?: number }) => void;
  settle: (outcome: { ok: true; msg: Extract<WorkerToParentMessage, { type: 'ok' }> } | { ok: false; err: Error }) => void;
  abortCleanup?: () => void;
  deadlineTimer: NodeJS.Timeout;
};

type WorkerSlot = {
  child: ChildProcess;
  pid: number;
  busy: boolean;
  dead: boolean;
  tasksCompleted: number;
  activeTask?: ActiveExecution;
};

type QueuedWaiter = {
  executionId: string;
  resolve: () => void;
  reject: (err: Error) => void;
  cleanupAbort?: () => void;
};

function buildRestrictedWorkerEnv(sandboxRoot: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === 'string') {
      env[key] = val;
    }
  }
  env.NODE_ENV = config.isProduction ? 'production' : config.isTest ? 'test' : 'development';
  env.PDFLY_ISOLATED_WORKER = '1';
  env.PDFLY_SANDBOX_ROOT = sandboxRoot;
  env.PDFLY_ALLOW_TEST_OPS = config.isTest ? '1' : '0';
  env.TMP = sandboxRoot;
  env.TEMP = sandboxRoot;
  env.TMPDIR = sandboxRoot;
  env.UV_THREADPOOL_SIZE = '2';
  env.JOB_TIMEOUT_MS = String(config.jobTimeoutMs);
  env.MAX_FILE_SIZE_MB = String(Math.max(1, Math.round(config.maxFileSizeBytes / (1024 * 1024))));
  env.MAX_FILES = String(config.maxFiles);
  env.MAX_TOTAL_UPLOAD_MB = String(Math.max(1, Math.round(config.maxTotalUploadBytes / (1024 * 1024))));
  return env;
}

function setChildRefState(child: ChildProcess, referenced: boolean): void {
  const ipcChannel = (child as ChildProcess & { channel?: { ref?: () => void; unref?: () => void } }).channel;
  const stdout = child.stdout as (NodeJS.ReadableStream & { unref?: () => void; ref?: () => void }) | null;
  const stderr = child.stderr as (NodeJS.ReadableStream & { unref?: () => void; ref?: () => void }) | null;
  if (referenced) {
    child.ref();
    ipcChannel?.ref?.();
    stdout?.ref?.();
    stderr?.ref?.();
  } else {
    child.unref();
    ipcChannel?.unref?.();
    stdout?.unref?.();
    stderr?.unref?.();
  }
}

async function removeWorkDirRobust(workDir: string): Promise<void> {
  const delays = [0, 30, 80, 180];
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    if (delays[attempt] > 0) {
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
    try {
      await rm(workDir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === delays.length - 1) {
        logger.warn('worker.workdir.cleanupFailed', {
          stage: 'cleanup',
          attempt: attempt + 1,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      }
    }
  }
}

export class ExecutionSupervisor {
  private activeCount = 0;
  private readonly waiting: QueuedWaiter[] = [];
  private readonly slots = new Set<WorkerSlot>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly lastProgressGrandchildPid = new Map<string, number>();
  private closed = false;
  private sandboxInitialized = false;

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueued: number,
    private readonly sandboxRoot: string = config.workerSandboxDir,
    private readonly maxMemoryMb: number = config.workerMaxMemoryMb,
    private readonly maxTasksPerChild: number = config.workerMaxTasksPerChild,
  ) {}

  stats(): JobQueueStats {
    return {
      active: this.activeCount,
      queued: this.waiting.length,
      maxConcurrent: this.maxConcurrent,
      maxQueued: this.maxQueued,
    };
  }

  getObservedGrandchildPidForTests(executionId: string): number | undefined {
    return this.lastProgressGrandchildPid.get(executionId);
  }

  cancel(executionId: string): boolean {
    const queuedIdx = this.waiting.findIndex((w) => w.executionId === executionId);
    if (queuedIdx >= 0) {
      const [removed] = this.waiting.splice(queuedIdx, 1);
      removed.cleanupAbort?.();
      removed.reject(new AppError('Job was cancelled.', 499, 'JOB_CANCELLED'));
      return true;
    }
    const ctrl = this.activeControllers.get(executionId);
    if (ctrl) {
      ctrl.abort();
      return true;
    }
    return false;
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    if (this.closed) {
      throw new AppError('Execution service is shutting down.', 503, 'SERVICE_UNAVAILABLE');
    }
    if (request.signal?.aborted) {
      throw new AppError('Job was cancelled.', 499, 'JOB_CANCELLED');
    }

    const executionId = request.executionId ?? randomUUID();
    const internalAbort = new AbortController();
    const onExternalAbort = () => internalAbort.abort();
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });
    this.activeControllers.set(executionId, internalAbort);

    // The operation timeout begins at dispatch. Queueing and staging share a separate budget.
    const preparationDeadline = setTimeout(() => internalAbort.abort(
      new AppError('Timed out preparing document processing.', 408, 'JOB_TIMEOUT'),
    ), config.jobTimeoutMs);
    const queuedAt = Date.now();
    try {
      await this.acquireSlot(executionId, internalAbort.signal);
    } catch (err) {
      request.signal?.removeEventListener('abort', onExternalAbort);
      this.activeControllers.delete(executionId);
      clearTimeout(preparationDeadline);
      throw internalAbort.signal.reason instanceof AppError ? internalAbort.signal.reason : err;
    }

    const waitMs = Date.now() - queuedAt;
    if (waitMs > 1_000) {
      logger.warn('job.queue.wait', {
        executionId,
        tool: request.operation,
        waitMs,
      });
    }

    const workDir = path.join(this.sandboxRoot, `job-${executionId}-${randomUUID().slice(0, 8)}`);
    const started = process.hrtime.bigint();
    let slot: WorkerSlot | undefined;

    try {
      await this.ensureSandboxRoot();
      await mkdir(path.join(workDir, 'in'), { recursive: true, mode: 0o700 });
      await mkdir(path.join(workDir, 'out'), { recursive: true, mode: 0o700 });
      await mkdir(path.join(workDir, 'tmp'), { recursive: true, mode: 0o700 });

      const descriptors: WorkerInputDescriptor[] = [];
      for (let i = 0; i < request.files.length; i += 1) {
        const f = request.files[i];
        const diskName = `input-${i}.bin`;
        await writeFile(path.join(workDir, 'in', diskName), f.buffer, { mode: 0o600, signal: internalAbort.signal });
        descriptors.push({
          diskName,
          originalname: f.originalname,
          mimetype: f.mimetype,
        });
      }

      if (internalAbort.signal.aborted) {
        throw new AppError('Job was cancelled.', 499, 'JOB_CANCELLED');
      }

      slot = await this.checkoutWorkerSlot(internalAbort.signal);
      clearTimeout(preparationDeadline);
      if (internalAbort.signal.aborted) {
        throw new AppError('Job was cancelled.', 499, 'JOB_CANCELLED');
      }
      setChildRefState(slot.child, true);
      request.onWorkerSpawned?.({ workerPid: slot.pid, workDir });

      const timeoutMs =
        typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
          ? request.timeoutMs
          : config.jobTimeoutMs;
      const hadSecrets = Boolean(request.secrets?.password || request.secrets?.ownerPassword);

      const okMsg = await this.dispatchToSlot(slot, {
        type: 'exec',
        id: executionId,
        operation: request.operation,
        workDir,
        inputs: descriptors,
        options: request.options,
        secrets: request.secrets ? { ...request.secrets } : undefined,
        timeoutMs,
      }, internalAbort.signal, hadSecrets);

      const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);

      // Output retrieval has its own bounded window and remains cancellable after IPC completes.
      const retrieval = AbortSignal.any([internalAbort.signal, AbortSignal.timeout(config.jobTimeoutMs)]);
      if (okMsg.resultKind === 'file') {
        const data = await readFile(path.join(workDir, 'out', 'output.bin'), { signal: retrieval });
        return {
          kind: 'file',
          output: {
            name: okMsg.outputName ?? 'output.pdf',
            mime: okMsg.outputMime ?? 'application/pdf',
            data,
          },
          meta: okMsg.meta,
          workerPid: okMsg.pid,
          durationMs,
        };
      }

      const rawJson = await readFile(path.join(workDir, 'out', 'output.json'), { encoding: 'utf8', signal: retrieval });
      return {
        kind: 'json',
        data: JSON.parse(rawJson) as Record<string, unknown>,
        meta: okMsg.meta,
        workerPid: okMsg.pid,
        durationMs,
      };
    } catch (error) {
      if (internalAbort.signal.aborted) {
        if (internalAbort.signal.reason instanceof AppError) throw internalAbort.signal.reason;
        throw new AppError('Job was cancelled.', 499, 'JOB_CANCELLED');
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw new AppError('Timed out retrieving document output.', 408, 'JOB_TIMEOUT');
      }
      throw error;
    } finally {
      clearTimeout(preparationDeadline);
      request.signal?.removeEventListener('abort', onExternalAbort);
      this.activeControllers.delete(executionId);
      if (slot && !slot.dead) {
        slot.busy = false;
        setChildRefState(slot.child, false);
      }
      await removeWorkDirRobust(workDir);
      this.releaseSlot();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    while (this.waiting.length > 0) {
      const waiter = this.waiting.shift();
      waiter?.cleanupAbort?.();
      waiter?.reject(new AppError('Execution service closed.', 503, 'SERVICE_UNAVAILABLE'));
    }
    const children = [...this.slots].map((s) => {
      s.dead = true;
      return s.child;
    });
    this.slots.clear();
    await Promise.all(children.map((c) => terminateProcessTree(c)));
  }

  private async ensureSandboxRoot(): Promise<void> {
    if (this.sandboxInitialized) return;
    await mkdir(this.sandboxRoot, { recursive: true, mode: 0o700 });
    this.sandboxInitialized = true;
  }

  private acquireSlot(executionId: string, signal: AbortSignal): Promise<void> {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      return Promise.resolve();
    }
    if (this.waiting.length >= this.maxQueued) {
      return Promise.reject(
        new AppError('The service is busy. Please try again shortly.', 503, 'QUEUE_FULL'),
      );
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        executionId,
        resolve: () => {
          waiter.cleanupAbort?.();
          this.activeCount += 1;
          resolve();
        },
        reject: (err) => {
          waiter.cleanupAbort?.();
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = this.waiting.indexOf(waiter);
        if (idx >= 0) {
          this.waiting.splice(idx, 1);
          reject(new AppError('Job was cancelled.', 499, 'JOB_CANCELLED'));
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      waiter.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      this.waiting.push(waiter);
    });
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waiting.shift();
    if (next) next.resolve();
  }

  private async checkoutWorkerSlot(signal: AbortSignal): Promise<WorkerSlot> {
    for (const candidate of this.slots) {
      if (!candidate.busy && !candidate.dead && candidate.child.connected) {
        candidate.busy = true;
        return candidate;
      }
    }
    return this.spawnWorkerSlot(signal);
  }

  private spawnWorkerSlot(signal: AbortSignal): Promise<WorkerSlot> {
    const ext = path.extname(__filename);
    const workerScript = path.join(__dirname, `childWorker${ext}`);
    // Child cwd is the sandbox dir, so loader specifiers must be absolute (bare 'tsx' would not resolve there).
    const execArgv =
      ext === '.ts'
        ? [`--max-old-space-size=${this.maxMemoryMb}`, '--import', pathToFileURL(require.resolve('tsx')).href]
        : [`--max-old-space-size=${this.maxMemoryMb}`];

    const launchTime = performance.now();
    const child = fork(workerScript, [], {
      cwd: this.sandboxRoot,
      env: buildRestrictedWorkerEnv(this.sandboxRoot),
      execArgv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    const startupFields = () => ({
      pid: child.pid ?? 0,
      stage: ext === '.ts' ? 'typescript' : 'javascript',
      durationMs: Math.round(performance.now() - launchTime),
      ipcConnected: child.connected,
    });
    logger.info('worker.starting', startupFields());

    // Drain stdout/stderr so pipes never block; never log raw untrusted parser stdout
    child.stdout?.resume();
    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-400);
    });

    const slot: WorkerSlot = {
      child,
      pid: child.pid ?? 0,
      busy: true,
      dead: false,
      tasksCompleted: 0,
    };
    this.slots.add(slot);

    return new Promise<WorkerSlot>((resolve, reject) => {
      let ready = false;
      const abortStartup = () => {
        if (slot.dead || ready) return;
        slot.dead = true;
        this.slots.delete(slot);
        clearTimeout(startupTimer);
        void terminateProcessTree(child).then(() =>
          reject(new AppError('Job was cancelled.', 499, 'JOB_CANCELLED')),
        );
      };
      const startupTimer = setTimeout(() => {
        if (slot.dead || ready) return;
        signal.removeEventListener('abort', abortStartup);
        logger.error('worker.startup.timeout', startupFields());
        slot.dead = true;
        this.slots.delete(slot);
        void terminateProcessTree(child);
        reject(new AppError('Isolated worker failed to initialize in time.', 500, 'WORKER_INIT_TIMEOUT'));
      }, 15_000);
      startupTimer.unref();

      const onMessage = (raw: unknown) => {
        if (!raw || typeof raw !== 'object') return;
        if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_IPC_MESSAGE_BYTES) {
          slot.dead = true;
          this.slots.delete(slot);
          const task = slot.activeTask;
          slot.activeTask = undefined;
          void terminateProcessTree(child).then(() => {
            task?.settle({
              ok: false,
              err: new AppError('Worker IPC payload exceeded safety bounds.', 500, 'WORKER_IPC_VIOLATION'),
            });
          });
          return;
        }

        const msg = raw as WorkerToParentMessage;
        if (slot.dead) return;
        if (msg.type === 'ready' && !ready) {
          signal.removeEventListener('abort', abortStartup);
          ready = true;
          clearTimeout(startupTimer);
          logger.info('worker.ready', startupFields());
          slot.pid = msg.pid;
          resolve(slot);
          return;
        }

        const task = slot.activeTask;
        if (!task || ('id' in msg && msg.id !== task.id)) return;

        if (msg.type === 'progress') {
          if (typeof msg.grandchildPid === 'number') {
            this.lastProgressGrandchildPid.set(task.id, msg.grandchildPid);
          }
          task.onProgress?.({ grandchildPid: msg.grandchildPid });
          return;
        }

        if (msg.type === 'ok') {
          slot.activeTask = undefined;
          slot.tasksCompleted += 1;
          const rssThreshold = this.maxMemoryMb * 1024 * 1024 * 0.85;
          const shouldRecycle =
            task.hadSecrets ||
            slot.tasksCompleted >= this.maxTasksPerChild ||
            msg.rssBytes >= rssThreshold;
          task.settle({ ok: true, msg });
          if (shouldRecycle) {
            slot.dead = true;
            this.slots.delete(slot);
            void terminateProcessTree(child);
          }
          return;
        }

        if (msg.type === 'err') {
          slot.activeTask = undefined;
          slot.tasksCompleted += 1;
          const domainErr = msg.isAppError
            ? new AppError(msg.message, msg.status, msg.code)
            : new AppError(
                'Something went wrong while processing your file. Please try again.',
                500,
                msg.code || 'INTERNAL_ERROR',
              );
          task.settle({ ok: false, err: domainErr });
          if (task.hadSecrets) {
            slot.dead = true;
            this.slots.delete(slot);
            void terminateProcessTree(child);
          }
        }
      };

      const signalForStartup = signal;
      const onCrashOrExit = (code: number | null, signal: NodeJS.Signals | null) => {
        signalForStartup.removeEventListener('abort', abortStartup);
        const alreadyRetired = slot.dead;
        slot.dead = true;
        this.slots.delete(slot);
        if (alreadyRetired && !ready) return;
        if (!ready) {
          logger.error('worker.startup.exit', { ...startupFields(), exitCode: code, signal });
          clearTimeout(startupTimer);
          reject(
            new AppError(
              'Isolated worker exited during initialization.',
              500,
              'WORKER_INIT_FAILED',
            ),
          );
          return;
        }
        const task = slot.activeTask;
        if (task) {
          slot.activeTask = undefined;
          logger.error('worker.crashed', {
            executionId: task.id,
            pid: slot.pid,
            exitCode: code ?? -1,
            signal: signal ?? 'NONE',
            reason: stderrTail ? 'nonzero_exit_with_stderr' : 'unexpected_exit',
          });
          task.settle({
            ok: false,
            err: new AppError(
              'Document processing worker terminated unexpectedly.',
              500,
              'WORKER_CRASHED',
            ),
          });
        }
      };

      signal.addEventListener('abort', abortStartup, { once: true });
      if (signal.aborted) abortStartup();
      child.on('message', onMessage);
      child.once('exit', onCrashOrExit);
      child.once('error', () => {
        signalForStartup.removeEventListener('abort', abortStartup);
        const alreadyRetired = slot.dead;
        slot.dead = true;
        this.slots.delete(slot);
        if (alreadyRetired && !ready) return;
        if (!ready) {
          clearTimeout(startupTimer);
          logger.error('worker.startup.error', startupFields());
          reject(new AppError('Could not start isolated worker.', 500, 'WORKER_INIT_FAILED'));
          return;
        }
        const task = slot.activeTask;
        if (task) {
          slot.activeTask = undefined;
          task.settle({
            ok: false,
            err: new AppError('Document processing worker error.', 500, 'WORKER_CRASHED'),
          });
        }
      });
    });
  }

  private dispatchToSlot(
    slot: WorkerSlot,
    message: Extract<ParentToWorkerMessage, { type: 'exec' }>,
    signal: AbortSignal,
    hadSecrets: boolean,
  ): Promise<Extract<WorkerToParentMessage, { type: 'ok' }>> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let terminating = false;

      const finish = (
        outcome:
          | { ok: true; msg: Extract<WorkerToParentMessage, { type: 'ok' }> }
          | { ok: false; err: Error },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        active.abortCleanup?.();
        if (outcome.ok) resolve(outcome.msg);
        else reject(outcome.err);
      };

      const deadlineTimer = setTimeout(() => {
        if (settled || terminating) return;
        terminating = true;
        slot.dead = true;
        slot.activeTask = undefined;
        this.slots.delete(slot);
        void terminateProcessTree(slot.child).then(() => {
          logger.warn('worker.timeout.killed', {
            executionId: message.id,
            tool: message.operation,
            pid: slot.pid,
            timeoutMs: message.timeoutMs,
          });
          finish({
            ok: false,
            err: new AppError(
              'Processing timed out on this file. Try splitting or processing smaller batches.',
              408,
              'JOB_TIMEOUT',
            ),
          });
        });
      }, message.timeoutMs);

      const onAbort = () => {
        if (settled || terminating) return;
        terminating = true;
        slot.dead = true;
        slot.activeTask = undefined;
        this.slots.delete(slot);
        void terminateProcessTree(slot.child).then(() => {
          logger.info('worker.cancelled.killed', {
            executionId: message.id,
            tool: message.operation,
            pid: slot.pid,
          });
          finish({
            ok: false,
            err: new AppError('Job was cancelled.', 499, 'JOB_CANCELLED'),
          });
        });
      };

      signal.addEventListener('abort', onAbort, { once: true });

      const active: ActiveExecution = {
        id: message.id,
        workDir: message.workDir,
        hadSecrets,
        settle: finish,
        abortCleanup: () => signal.removeEventListener('abort', onAbort),
        deadlineTimer,
      };
      slot.activeTask = active;

      if (signal.aborted) {
        onAbort();
        return;
      }
      slot.child.send(message, (sendErr) => {
        if (sendErr && !settled && !terminating) {
          slot.dead = true;
          slot.activeTask = undefined;
          this.slots.delete(slot);
          void terminateProcessTree(slot.child).then(() => {
            finish({
              ok: false,
              err: new AppError('Failed to dispatch task to worker.', 500, 'WORKER_CRASHED'),
            });
          });
        }
      });
    });
  }
}
