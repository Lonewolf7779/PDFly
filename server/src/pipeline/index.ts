import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import { config } from '../config';
import { AppError } from '../errors';
import { recordJobCreated } from '../metrics';
import { storage } from '../storage';
import { hasSignature, isImage, sanitizeFilename } from '../utils/files';
import { startCleanup } from './cleanup';
import type { ToolName } from './options';
import { processJob } from './processor';
import { createJobQueue } from './queue';
import { createJobStore } from './store';
import type { JobRecord, PublicJob, StoredInput } from './types';

const jobStore = createJobStore();
const jobQueue = createJobQueue();

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function toPublicJob(record: JobRecord): PublicJob {
  return {
    id: record.id,
    tool: record.tool,
    status: record.status,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
    expiresAt: new Date(record.expiresAt).toISOString(),
    output: record.output
      ? {
          name: record.output.name,
          mime: record.output.mime,
          size: record.output.size,
          downloadUrl: `/api/jobs/${record.id}/download`,
        }
      : undefined,
    meta: record.meta,
    error: record.error,
  };
}

function validateFiles(tool: ToolName, files: Express.Multer.File[]): void {
  if (files.length === 0) throw new AppError('Please select a file.');
  if ((tool === 'merge' || tool === 'compare-pdf') && files.length < 2) {
    throw new AppError(
      tool === 'compare-pdf'
        ? 'Select two PDF files to compare.'
        : 'Select at least two PDF files to merge.',
    );
  }
  if (tool !== 'merge' && tool !== 'compare-pdf' && tool !== 'images-to-pdf' && files.length !== 1) {
    throw new AppError('This tool accepts exactly one file.');
  }

  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > config.maxTotalUploadBytes) {
    throw new AppError(
      `Total upload must be smaller than ${Math.round(config.maxTotalUploadBytes / (1024 * 1024))} MB.`,
      413,
      'PAYLOAD_TOO_LARGE',
    );
  }

  for (const file of files) {
    if (tool === 'images-to-pdf') {
      if (!isImage(file.buffer)) {
        throw new AppError(`"${file.originalname}" is not a supported image (JPEG, PNG or WebP).`, 415);
      }
    } else if (tool === 'ocr-pdf') {
      if (!hasSignature(file.buffer, 'pdf') && !isImage(file.buffer)) {
        throw new AppError(`"${file.originalname}" must be a PDF or image (JPEG, PNG, WebP).`, 415);
      }
    } else if (tool === 'office-to-pdf') {
      if (!/\.(docx|xlsx|csv|txt|md)$/i.test(file.originalname)) {
        throw new AppError('Upload a .docx, .xlsx, .csv, .txt or .md file.', 415);
      }
    } else if (tool === 'html-to-pdf') {
      if (!/\.(html?|txt|md)$/i.test(file.originalname)) {
        throw new AppError('Upload an .html, .htm, .txt or .md file.', 415);
      }
    } else if (!hasSignature(file.buffer, 'pdf')) {
      throw new AppError(`"${file.originalname}" is not a valid PDF file.`, 415);
    }
  }
}

export async function createJob(input: {
  tool: ToolName;
  files: Express.Multer.File[];
  options: unknown;
}): Promise<{ job: PublicJob; ownerToken: string }> {
  validateFiles(input.tool, input.files);

  const id = randomUUID();
  const ownerToken = randomBytes(32).toString('base64url');
  const inputs: StoredInput[] = [];

  try {
    for (const [index, file] of input.files.entries()) {
      const key = `inputs/${id}/${index}-${sanitizeFilename(file.originalname)}`;
      await storage.put(key, file.buffer, file.mimetype);
      inputs.push({
        key,
        name: file.originalname,
        mime: file.mimetype,
        size: file.size,
      });
    }

    const now = Date.now();
    const record: JobRecord = {
      id,
      tool: input.tool,
      status: 'queued',
      ownerHash: hashToken(ownerToken),
      options: input.options,
      inputs,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + config.jobTtlSeconds * 1000,
    };

    await jobStore.create(record);
    try {
      await jobQueue.enqueue(id);
    } catch (error) {
      await jobStore.delete(id);
      throw error;
    }
    recordJobCreated(input.tool);
    return { job: toPublicJob(record), ownerToken };
  } catch (error) {
    await storage.deletePrefix(`inputs/${id}`).catch(() => undefined);
    throw error;
  }
}

export async function authorizeJob(id: string, token: string | undefined): Promise<JobRecord | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id) || !token) return null;
  const record = await jobStore.get(id);
  if (!record) return null;

  const provided = Buffer.from(hashToken(token), 'hex');
  const expected = Buffer.from(record.ownerHash, 'hex');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  return record;
}

export async function getPublicJob(id: string, token: string | undefined): Promise<PublicJob | null> {
  const record = await authorizeJob(id, token);
  return record ? toPublicJob(record) : null;
}

export async function getJobDownload(
  id: string,
  token: string | undefined,
): Promise<{ stream: Readable; record: JobRecord }> {
  const record = await authorizeJob(id, token);
  if (!record) throw new AppError('Job not found or expired.', 404, 'JOB_NOT_FOUND');
  if (!record.output) throw new AppError('This job is not ready yet.', 409, 'JOB_NOT_READY');
  return { stream: await storage.getStream(record.output.key), record };
}

export async function deleteJobNow(id: string, token: string | undefined): Promise<boolean> {
  const record = await authorizeJob(id, token);
  if (!record) return false;
  await Promise.all([
    storage.deletePrefix(`outputs/${id}`).catch(() => undefined),
    storage.deletePrefix(`inputs/${id}`).catch(() => undefined),
    jobStore.delete(id).catch(() => undefined),
  ]);
  return true;
}

export async function checkPipelineHealth(): Promise<{ queue: boolean; storage: boolean }> {
  const [queue, storageHealthy] = await Promise.all([
    jobQueue.healthCheck().catch(() => false),
    storage.healthCheck().catch(() => false),
  ]);
  return { queue, storage: storageHealthy };
}

export function startInlineWorker(): void {
  jobQueue.start((jobId) => processJob(jobStore, jobId));
  startCleanup();
}

export async function closePipeline(): Promise<void> {
  await jobQueue.close();
}
