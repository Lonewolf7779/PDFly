import { commitQuota, releaseQuota } from '../accounts/service';
import { config } from '../config';
import { AppError } from '../errors';
import { documentExecutionService } from '../execution';
import { logger, serializeError } from '../logger';
import { recordJobFinished } from '../metrics';
import type { UploadedFile } from '../services/pdf.service';
import { storage } from '../storage';
import { sanitizeFilename } from '../utils/files';
import { isJobCancelled } from './index';
import {
  consumeStagedJobSecrets,
  extractJobSecrets,
  purgeJobSecrets,
  type JobSecrets,
} from './secrets';
import type { JobStore } from './store';
import type { JobError, JobOutput } from './types';

function toJobError(error: unknown): JobError {
  if (error instanceof AppError) return { message: error.message, code: error.code };
  return {
    message: 'Something went wrong while processing your file. Please try again.',
    code: 'INTERNAL_ERROR',
  };
}

export async function processJob(store: JobStore, jobId: string): Promise<void> {
  if (isJobCancelled(jobId)) {
    await purgeJobSecrets(jobId);
    return;
  }

  const record = await store.get(jobId);
  if (!record || record.status !== 'queued') return;

  const started = process.hrtime.bigint();
  const inputKeys = record.inputs.map((input) => input.key);
  const { scrubbedOptions, secrets: inlineFallbackSecrets } = extractJobSecrets(record.options);
  let runtimeSecrets: JobSecrets | undefined;

  // Claim job and ensure any residual fields are scrubbed immediately
  const claimed = await store.update(jobId, {
    status: 'processing',
    options: scrubbedOptions,
  });
  if (!claimed) return;

  try {
    runtimeSecrets = await consumeStagedJobSecrets(jobId,record.tool) ?? inlineFallbackSecrets;
    const files: UploadedFile[] = [];
    for (const input of record.inputs) {
      files.push({
        originalname: input.name,
        mimetype: input.mime,
        buffer: await storage.getBuffer(input.key),
      });
    }

    if (isJobCancelled(jobId)) {
      throw new AppError('Job was cancelled.', 499, 'JOB_CANCELLED');
    }

    const { output: result, meta } = await documentExecutionService.executeFile({
      executionId: jobId,
      subjectKey: record.quotaReservation?.subjectKey,
      operation: record.tool,
      files,
      options: scrubbedOptions,
      secrets: runtimeSecrets,
      timeoutMs: config.jobTimeoutMs,
    });

    if (runtimeSecrets) {
      runtimeSecrets.password = undefined;
      runtimeSecrets.ownerPassword = undefined;
    }

    if (isJobCancelled(jobId)) {
      throw new AppError('Job was cancelled.', 499, 'JOB_CANCELLED');
    }

    const output: JobOutput = {
      key: `outputs/${jobId}/${sanitizeFilename(result.name)}`,
      name: result.name,
      mime: result.mime,
      size: result.data.length,
    };

    await storage.deletePrefix(`outputs/${jobId}`);
    await storage.put(output.key, result.data, output.mime);

    commitQuota(record.quotaReservation);
    const updated = await store.update(jobId, {
      status: 'completed',
      output,
      meta,
      options: scrubbedOptions,
      quotaReservation: record.quotaReservation
        ? { ...record.quotaReservation, settled: true }
        : undefined,
    });
    if (!updated) {
      await storage.deletePrefix(`outputs/${jobId}`).catch(() => undefined);
      await storage.deleteKeys(inputKeys).catch(() => undefined);
      return;
    }

    await storage.deleteKeys(inputKeys).catch((error) => {
      logger.warn('job.input.cleanupFailed', {
        jobId,
        tool: record.tool,
        stage: 'cleanup',
        error: serializeError(error),
      });
    });

    const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
    recordJobFinished(record.tool, 'completed', durationMs);
    logger.info('job.complete', {
      jobId,
      tool: record.tool,
      stage: 'completed',
      outputBytes: output.size,
      durationMs,
    });
  } catch (error) {
    if (runtimeSecrets) {
      runtimeSecrets.password = undefined;
      runtimeSecrets.ownerPassword = undefined;
    }
    await purgeJobSecrets(jobId);

    if (record.quotaReservation) {
      await releaseQuota(record.quotaReservation).catch(() => undefined);
    }

    const jobError = toJobError(error);
    const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
    const isCancel = jobError.code === 'JOB_CANCELLED' || isJobCancelled(jobId);

    if (!isCancel) {
      recordJobFinished(record.tool, 'failed', durationMs);
      logger.error('job.failed', {
        jobId,
        tool: record.tool,
        stage: 'processing',
        errorCode: jobError.code,
        error: serializeError(error),
        durationMs,
      });
      await store.update(jobId, {
        status: 'failed',
        error: jobError,
        options: scrubbedOptions,
        quotaReservation: record.quotaReservation
          ? { ...record.quotaReservation, settled: true }
          : undefined,
      });
    }

    await storage.deleteKeys(inputKeys).catch(() => undefined);
    await storage.deletePrefix(`outputs/${jobId}`).catch(() => undefined);
  } finally {
    if (runtimeSecrets) {
      runtimeSecrets.password = undefined;
      runtimeSecrets.ownerPassword = undefined;
    }
    await purgeJobSecrets(jobId);
  }
}
