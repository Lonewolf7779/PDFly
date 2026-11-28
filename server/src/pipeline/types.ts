import type { ToolName } from './options';

export type JobStatus = 'queued' | 'processing' | 'completed' | 'failed';

export type StoredInput = {
  key: string;
  name: string;
  mime: string;
  size: number;
};

export type JobOutput = {
  key: string;
  name: string;
  mime: string;
  size: number;
};

export type JobMeta = Record<string, string | number | boolean>;

export type JobError = {
  message: string;
  code: string;
};

export type JobRecord = {
  id: string;
  tool: ToolName;
  status: JobStatus;
  ownerHash: string;
  options: unknown;
  inputs: StoredInput[];
  output?: JobOutput;
  meta?: JobMeta;
  error?: JobError;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
};

export type PublicJob = {
  id: string;
  tool: ToolName;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  output?: {
    name: string;
    mime: string;
    size: number;
    downloadUrl: string;
  };
  meta?: JobMeta;
  error?: JobError;
};
