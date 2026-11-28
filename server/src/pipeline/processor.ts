import { AppError } from '../errors';
import { logger, serializeError } from '../logger';
import { recordJobFinished } from '../metrics';
import { compressPdf } from '../services/compress.service';
import {
  imagesToPdf,
  mergePdfs,
  rotatePdf,
  splitPdf,
  type OutputFile,
  type UploadedFile,
} from '../services/pdf.service';
import { sanitizeFilename } from '../utils/files';
import { zipFiles } from '../utils/zip';
import { storage } from '../storage';
import type { CompressOptions, ImageOptions, RotateOptions, SplitOptions } from './options';
import type { JobError, JobMeta, JobOutput, JobRecord } from './types';
import type { JobStore } from './store';

function toJobError(error: unknown): JobError {
  if (error instanceof AppError) return { message: error.message, code: error.code };
  return {
    message: 'Something went wrong while processing your file. Please try again.',
    code: 'INTERNAL_ERROR',
  };
}

async function execute(
  record: JobRecord,
  files: UploadedFile[],
): Promise<{ output: OutputFile; meta?: JobMeta }> {
  switch (record.tool) {
    case 'merge':
      return { output: await mergePdfs(files) };
    case 'split':
      return {
        output: {
          name: 'pdfly-split-pages.zip',
          mime: 'application/zip',
          data: await zipFiles(await splitPdf(files[0], record.options as SplitOptions)),
        },
      };
    case 'compress': {
      const result = await compressPdf(files[0], (record.options as CompressOptions).level);
      return {
        output: { name: 'pdfly-compressed.pdf', mime: 'application/pdf', data: result.data },
        meta: {
          originalSize: result.originalSize,
          optimized: result.optimized,
          replacedImages: result.replacedImages,
        },
      };
    }
    case 'rotate':
      return { output: await rotatePdf(files[0], record.options as RotateOptions) };
    case 'images-to-pdf':
      return { output: await imagesToPdf(files, record.options as ImageOptions) };
  }
}

export async function processJob(store: JobStore, jobId: string): Promise<void> {
  const record = await store.get(jobId);
  if (!record || record.status === 'completed') return;

  const started = process.hrtime.bigint();
  const inputKeys = record.inputs.map((input) => input.key);
  await store.update(jobId, { status: 'processing' });

  try {
    const files: UploadedFile[] = [];
    for (const input of record.inputs) {
      files.push({
        originalname: input.name,
        mimetype: input.mime,
        buffer: await storage.getBuffer(input.key),
      });
    }

    const { output: result, meta } = await execute(record, files);
    const output: JobOutput = {
      key: `outputs/${jobId}/${sanitizeFilename(result.name)}`,
      name: result.name,
      mime: result.mime,
      size: result.data.length,
    };

    await storage.deletePrefix(`outputs/${jobId}`);
    await storage.put(output.key, result.data, output.mime);
    const updated = await store.update(jobId, { status: 'completed', output, meta });
    if (!updated) {
      await storage.deletePrefix(`outputs/${jobId}`);
      return;
    }
    await storage.deleteKeys(inputKeys).catch((error) => {
      logger.warn('job.input.cleanupFailed', { jobId, error: serializeError(error) });
    });
    const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
    recordJobFinished(record.tool, 'completed', durationMs);
    logger.info('job.complete', {
      jobId,
      tool: record.tool,
      outputBytes: output.size,
      durationMs,
    });
  } catch (error) {
    const jobError = toJobError(error);
    const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
    recordJobFinished(record.tool, 'failed', durationMs);
    logger.error('job.failed', {
      jobId,
      tool: record.tool,
      error: serializeError(error),
      durationMs,
    });
    await store.update(jobId, { status: 'failed', error: jobError });
    await storage.deleteKeys(inputKeys).catch(() => undefined);
    await storage.deletePrefix(`outputs/${jobId}`).catch(() => undefined);
  }
}
