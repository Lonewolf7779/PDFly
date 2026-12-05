import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import { releaseQuota, type QuotaReservation } from '../accounts/service';
import type { User } from '../accounts/types';
import { config } from '../config';
import { AppError } from '../errors';
import { documentExecutionService } from '../execution';
import { cancel as cancelOperation, closeOperations, durable, getOperation } from '../operations/ledger';
import { processDurableJob, startDispatch, stopDispatch, visibleJob } from '../operations/jobs';
import { recordJobCreated } from '../metrics';
import { storage } from '../storage';
import { hasSignature, isImage, sanitizeFilename } from '../utils/files';
import { startCleanup } from './cleanup';
import type { ToolName } from './options';
import { processJob } from './processor';
import { createJobQueue } from './queue';
import {
  closeSecretStore,
  extractJobSecrets,
  purgeJobSecrets,
  stageJobSecrets,
  stripSensitiveJobOptions,
} from './secrets';
import { createJobStore } from './store';
import type { JobRecord, PublicJob, StoredInput } from './types';

export { stripSensitiveJobOptions } from './secrets';

const jobStore = createJobStore();
const jobQueue = createJobQueue();
const cancelledJobIds = new Set<string>();

export function isJobCancelled(id: string): boolean {
  return cancelledJobIds.has(id);
}

function rememberCancelled(id: string): void {
  if (cancelledJobIds.size >= 5_000) {
    const oldest = cancelledJobIds.values().next().value;
    if (oldest) cancelledJobIds.delete(oldest);
  }
  cancelledJobIds.add(id);
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function toPublicJob(record: JobRecord): PublicJob {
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

export function validateJobFiles(tool: ToolName, files: Express.Multer.File[]): void {
  if (tool === 'pdf-to-pdfa') {
    throw new AppError(
      'PDF to PDF/A conversion is temporarily unavailable while full ISO 19005 archival compliance and veraPDF validation are being completed.',
      503,
      'PDFA_TEMPORARILY_DISABLED',
    );
  }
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
        throw new AppError('Uploaded file is not a supported image (JPEG, PNG or WebP).', 415, 'INVALID_IMAGE');
      }
    } else if (tool === 'ocr-pdf') {
      if (!hasSignature(file.buffer, 'pdf') && !isImage(file.buffer)) {
        throw new AppError('Uploaded file must be a PDF or image (JPEG, PNG, WebP).', 415, 'INVALID_INPUT');
      }
    } else if (tool === 'office-to-pdf') {
      if (!/\.(docx|xlsx|csv|txt|md)$/i.test(file.originalname)) {
        throw new AppError('Upload a .docx, .xlsx, .csv, .txt or .md file.', 415, 'INVALID_OFFICE_FILE');
      }
    } else if (tool === 'html-to-pdf') {
      if (!/\.(html?|txt|md)$/i.test(file.originalname)) {
        throw new AppError('Upload an .html, .htm, .txt or .md file.', 415, 'INVALID_HTML_FILE');
      }
    } else if (!hasSignature(file.buffer, 'pdf')) {
      throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
    }
  }
}

export async function createJob(input: {
  tool: ToolName;
  files: Express.Multer.File[];
  options: unknown;
  ownerUserId?: string;
  quotaReservation?: QuotaReservation;
}): Promise<{ job: PublicJob; ownerToken: string }> {
  validateJobFiles(input.tool, input.files);

  const id = randomUUID();
  const ownerToken = randomBytes(32).toString('base64url');
  const inputs: StoredInput[] = [];
  const now = Date.now();
  const ttlMs = config.jobTtlSeconds * 1000;
  const expiresAt = now + ttlMs;

  // Unconditionally strip plaintext passwords from durable JobRecord options BEFORE storage/queue
  const { scrubbedOptions, secrets } = extractJobSecrets(input.options);
  await stageJobSecrets(id, input.tool, secrets, ttlMs);

  try {
    for (const [index, file] of input.files.entries()) {
      const key = `inputs/${id}/${index}-${sanitizeFilename(file.originalname)}`;
      await storage.put(key, file.buffer, file.mimetype);
      inputs.push({
        key,
        name: sanitizeFilename(file.originalname),
        mime: file.mimetype,
        size: file.size,
      });
    }

    const record: JobRecord = {
      id,
      tool: input.tool,
      status: 'queued',
      ownerHash: hashToken(ownerToken),
      ownerUserId: input.ownerUserId,
      quotaReservation: input.quotaReservation,
      options: scrubbedOptions,
      inputs,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    };

    await jobStore.create(record);
    try {
      await jobQueue.enqueue(id);
    } catch (error) {
      await purgeJobSecrets(id);
      await jobStore.delete(id);
      throw error;
    }
    recordJobCreated(input.tool);
    return { job: toPublicJob(record), ownerToken };
  } catch (error) {
    await purgeJobSecrets(id);
    await storage.deletePrefix(`inputs/${id}`).catch(() => undefined);
    throw error;
  }
}

export async function authorizeJob(
  id: string,
  token: string | undefined,
  callerUser?: User | null,
): Promise<JobRecord | null> {
  if (config.requireAuthForJobs && !callerUser) {
    throw new AppError('Sign in to access jobs.', 401, 'AUTH_REQUIRED');
  }
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) || !token) return null;
  const operation = durable ? await getOperation(id) : undefined;
  const record = operation ? visibleJob(operation) : await jobStore.get(id);
  if (!record) return null;

  // Enforce strict server-verified user ownership when a job belongs to an authenticated account
  if (record.ownerUserId) {
    if (!callerUser || callerUser.id !== record.ownerUserId) {
      return null;
    }
  } else if (callerUser) {
    // Prevent an authenticated user from claiming or probing anonymous jobs created outside their account
    return null;
  }

  const provided = Buffer.from(hashToken(token), 'hex');
  const expected = Buffer.from(record.ownerHash, 'hex');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  return record;
}

export async function getPublicJob(
  id: string,
  token: string | undefined,
  callerUser?: User | null,
): Promise<PublicJob | null> {
  const record = await authorizeJob(id, token, callerUser);
  return record ? toPublicJob(record) : null;
}

export async function getJobDownload(
  id: string,
  token: string | undefined,
  callerUser?: User | null,
): Promise<{ stream: Readable; record: JobRecord }> {
  const record = await authorizeJob(id, token, callerUser);
  if (!record) throw new AppError('Job not found or expired.', 404, 'JOB_NOT_FOUND');
  if (!record.output) throw new AppError('This job is not ready yet.', 409, 'JOB_NOT_READY');
  return { stream: await storage.getStream(record.output.key), record };
}

export async function deleteJobNow(
  id: string,
  token: string | undefined,
  callerUser?: User | null,
): Promise<boolean> {
  const record = await authorizeJob(id, token, callerUser);
  if (!record) return false;

  if (durable && await getOperation(id)) {
    await cancelOperation(id);
    await jobQueue.remove(id).catch(() => undefined);
    await purgeJobSecrets(id);
    await Promise.all([storage.deletePrefix('inputs/'+id),storage.deletePrefix('outputs/'+id)]);
    return true;
  }
  rememberCancelled(id);
  documentExecutionService.cancel(id);
  await jobQueue.remove(id).catch(() => undefined);
  await purgeJobSecrets(id);

  if (record.status !== 'completed' && record.quotaReservation) {
    await releaseQuota(record.quotaReservation).catch(() => undefined);
  }

  await jobStore
    .update(id, { status: 'cancelled', options: stripSensitiveJobOptions(record.options) })
    .catch(() => undefined);

  await Promise.all([
    storage.deletePrefix(`outputs/${id}`).catch(() => undefined),
    storage.deletePrefix(`inputs/${id}`).catch(() => undefined),
    jobStore.delete(id).catch(() => undefined),
  ]);
  return true;
}

/** Test-only accessor for verifying terminal JobRecord state in JobStore */
export async function inspectRawJobRecordForTests(id: string): Promise<JobRecord | null> {
  return jobStore.get(id);
}

export async function checkPipelineHealth(): Promise<{ queue: boolean; storage: boolean }> {
  const [queue, storageHealthy] = await Promise.all([
    jobQueue.healthCheck().catch(() => false),
    storage.healthCheck().catch(() => false),
  ]);
  return { queue, storage: storageHealthy };
}

export function startDispatchRecovery(): void {
  startDispatch(id => jobQueue.enqueue(id));
}

export function startInlineWorker(): void {
  jobQueue.start(async jobId => {
    if (!await processDurableJob(jobId)) await processJob(jobStore, jobId);
  });
  startCleanup();
}

export async function closePipeline(): Promise<void> {
  await stopDispatch();
  await jobQueue.close();
  await closeOperations();
  await documentExecutionService.close();
  await closeSecretStore();
}
