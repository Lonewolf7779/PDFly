import { config } from '../config';
import { AppError } from '../errors';
import type { JobMeta } from '../pipeline/types';
import type { DocumentPreflight, RenderedPage } from '../services/editor.service';
import type { OutputFile } from '../services/pdf.service';
import { ExecutionSupervisor } from './supervisor';
import type { EditRenderResultPayload, ExecutionRequest, ExecutionResult } from './types';

export { ExecutionSupervisor } from './supervisor';
export { isPidAlive, terminateProcessTree } from './processTree';
export type {
  EditApplyOptions,
  EditRenderOptions,
  ExecutionFileResult,
  ExecutionInputFile,
  ExecutionJsonResult,
  ExecutionOperation,
  ExecutionRequest,
  ExecutionResult,
  ExecutionSecrets,
} from './types';

export const executionSupervisor = new ExecutionSupervisor(
  Math.max(config.maxConcurrentJobs, config.workerConcurrency),
  config.maxQueuedJobs,
  config.workerSandboxDir,
  config.workerMaxMemoryMb,
  config.workerMaxTasksPerChild,
);

/**
 * Reusable, HTTP-independent Document Execution Service (Directive 004 Stage F):
 * Decouples deterministic document operations from Express controllers so synchronous routes,
 * async background jobs, future multi-step workflows, scheduled jobs, and developer APIs
 * share one isolated, quota-compatible execution boundary.
 */
export const documentExecutionService = {
  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    return executionSupervisor.execute(request);
  },

  async executeFile(
    request: ExecutionRequest,
  ): Promise<{ output: OutputFile; meta?: JobMeta; workerPid: number; durationMs: number }> {
    const res = await executionSupervisor.execute(request);
    if (res.kind !== 'file') {
      throw new AppError('Expected file output from document operation.', 500, 'INTERNAL_ERROR');
    }
    return {
      output: res.output,
      meta: res.meta,
      workerPid: res.workerPid,
      durationMs: res.durationMs,
    };
  },

  async executeEditRender(
    request: ExecutionRequest,
  ): Promise<{ pages: RenderedPage[]; preflight?: DocumentPreflight; workerPid: number; durationMs: number }> {
    const res = await executionSupervisor.execute(request);
    if (res.kind !== 'json' || !res.data || typeof res.data !== 'object') {
      throw new AppError('Expected rendered page metadata from editor render.', 500, 'INTERNAL_ERROR');
    }
    if (Array.isArray(res.data)) {
      return {
        pages: res.data as RenderedPage[],
        workerPid: res.workerPid,
        durationMs: res.durationMs,
      };
    }
    const payload = res.data as EditRenderResultPayload;
    if (!Array.isArray(payload.pages)) {
      throw new AppError('Expected rendered page metadata from editor render.', 500, 'INTERNAL_ERROR');
    }
    return {
      pages: payload.pages,
      preflight: payload.preflight,
      workerPid: res.workerPid,
      durationMs: res.durationMs,
    };
  },

  async executeEditPreflight(
    request: ExecutionRequest,
  ): Promise<{ preflight: DocumentPreflight; workerPid: number; durationMs: number }> {
    const res = await executionSupervisor.execute(request);
    if (res.kind !== 'json' || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
      throw new AppError('Expected document preflight metadata.', 500, 'INTERNAL_ERROR');
    }
    return {
      preflight: res.data as DocumentPreflight,
      workerPid: res.workerPid,
      durationMs: res.durationMs,
    };
  },

  async executeEditInspectText(
    request: ExecutionRequest,
  ): Promise<{ inspection: Record<string, unknown>; workerPid: number; durationMs: number }> {
    const res = await executionSupervisor.execute(request);
    if (res.kind !== 'json' || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
      throw new AppError('Expected genuine text inspection metadata.', 500, 'INTERNAL_ERROR');
    }
    return {
      inspection: res.data as Record<string, unknown>,
      workerPid: res.workerPid,
      durationMs: res.durationMs,
    };
  },

  cancel(executionId: string): boolean {
    return executionSupervisor.cancel(executionId);
  },

  stats() {
    return executionSupervisor.stats();
  },

  async close(): Promise<void> {
    await executionSupervisor.close();
  },
};
