import type { ToolName } from '../pipeline/options';
import type { JobMeta } from '../pipeline/types';
import type {
  DocumentPreflight,
  EditOperations,
  PageSpec,
  RenderedPage,
} from '../services/editor.service';
import type { OutputFile } from '../services/pdf.service';

export type TestIsolationOperation =
  | '__test-hang'
  | '__test-grandchild-hang'
  | '__test-crash'
  | '__test-env-probe';

export type ExecutionOperation =
  | ToolName
  | 'edit-preflight'
  | 'edit-render'
  | 'edit-apply'
  | 'edit-inspect-text'
  | TestIsolationOperation;

export type ExecutionInputFile = {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
};

export type ExecutionSecrets = {
  password?: string;
  ownerPassword?: string;
};

export type EditRenderOptions = {
  dpi: number;
  pages?: PageSpec[];
};

export type EditApplyOptions = {
  operations: EditOperations;
};

export type EditInspectTextOptions = {
  pageIndexes?: number[];
  maxRefs?: number;
};

export type ExecutionRequest = {
  executionId?: string;
  tenantId?: string;
  subjectKey?: string;
  operation: ExecutionOperation;
  files: ExecutionInputFile[];
  options?: unknown;
  secrets?: ExecutionSecrets;
  timeoutMs?: number;
  signal?: AbortSignal;
  onWorkerSpawned?: (info: { workerPid: number; workDir: string }) => void;
};

export type ExecutionFileResult = {
  kind: 'file';
  output: OutputFile;
  meta?: JobMeta;
  workerPid: number;
  durationMs: number;
};

export type ExecutionJsonResult<T = unknown> = {
  kind: 'json';
  data: T;
  meta?: JobMeta;
  workerPid: number;
  durationMs: number;
};

export type EditRenderResultPayload = {
  pages: RenderedPage[];
  preflight: DocumentPreflight;
};

export type ExecutionResult =
  | ExecutionFileResult
  | ExecutionJsonResult<RenderedPage[] | EditRenderResultPayload | DocumentPreflight | Record<string, unknown>>;

export type WorkerInputDescriptor = {
  diskName: string;
  originalname: string;
  mimetype: string;
};

export type ParentToWorkerMessage =
  | {
      type: 'exec';
      id: string;
      operation: ExecutionOperation;
      workDir: string;
      inputs: WorkerInputDescriptor[];
      options?: unknown;
      secrets?: ExecutionSecrets;
      timeoutMs: number;
    }
  | {
      type: 'shutdown';
    };

export type WorkerToParentMessage =
  | {
      type: 'ready';
      pid: number;
    }
  | {
      type: 'progress';
      id: string;
      grandchildPid?: number;
    }
  | {
      type: 'ok';
      id: string;
      resultKind: 'file' | 'json';
      outputName?: string;
      outputMime?: string;
      outputBytes?: number;
      meta?: JobMeta;
      rssBytes: number;
      pid: number;
    }
  | {
      type: 'err';
      id: string;
      isAppError: boolean;
      status: number;
      code: string;
      message: string;
      rssBytes: number;
      pid: number;
    };
