import { config } from '../config';
import { AppError } from '../errors';
import { logger, serializeError } from '../logger';
import { recordJobFinished } from '../metrics';
import {
  comparePdfs,
  organizePdf,
  pdfToPdfA,
  protectPdf,
  redactPdf,
  repairPdf,
  unlockPdf,
} from '../services/advanced-pdf.service';
import { compressPdf } from '../services/compress.service';
import {
  htmlToPdf,
  ocrPdf,
  officeToPdf,
  pdfToExcel,
  pdfToPpt,
  pdfToWord,
} from '../services/convert.service';
import {
  addHeaderFooterPdf,
  addPageNumbers,
  cropPdfMargins,
  editMetadataPdf,
  extractPagesPdf,
  flattenPdf,
  imagesToPdf,
  mergePdfs,
  pdfToImages,
  pdfToText,
  removePagesPdf,
  rotatePdf,
  splitPdf,
  watermarkPdf,
  type OutputFile,
  type UploadedFile,
} from '../services/pdf.service';
import { sanitizeFilename } from '../utils/files';
import { zipFiles } from '../utils/zip';
import { storage } from '../storage';
import type {
  CompressOptions,
  CropPdfOptions,
  ExtractPagesOptions,
  FlattenOptions,
  HeaderFooterOptions,
  HtmlToPdfOptions,
  ImageOptions,
  MetadataOptions,
  OcrPdfOptions,
  OrganizePdfOptions,
  PageNumbersOptions,
  PdfToImagesOptions,
  PdfToPdfAOptions,
  PdfToTextOptions,
  ProtectPdfOptions,
  RedactPdfOptions,
  RemovePagesOptions,
  RotateOptions,
  SplitOptions,
  UnlockPdfOptions,
  WatermarkOptions,
} from './options';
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
      const opts = record.options as CompressOptions;
      const result = await compressPdf(files[0], opts.level, opts.targetKb);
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
    case 'pdf-to-images':
      return { output: await pdfToImages(files[0], record.options as PdfToImagesOptions) };
    case 'watermark':
      return { output: await watermarkPdf(files[0], record.options as WatermarkOptions) };
    case 'page-numbers':
      return { output: await addPageNumbers(files[0], record.options as PageNumbersOptions) };
    case 'remove-pages':
      return { output: await removePagesPdf(files[0], record.options as RemovePagesOptions) };
    case 'extract-pages':
      return { output: await extractPagesPdf(files[0], record.options as ExtractPagesOptions) };
    case 'flatten':
      return { output: await flattenPdf(files[0], record.options as FlattenOptions) };
    case 'crop-pdf':
      return { output: await cropPdfMargins(files[0], record.options as CropPdfOptions) };
    case 'header-footer':
      return { output: await addHeaderFooterPdf(files[0], record.options as HeaderFooterOptions) };
    case 'pdf-to-text':
      return { output: await pdfToText(files[0], record.options as PdfToTextOptions) };
    case 'metadata':
      return { output: await editMetadataPdf(files[0], record.options as MetadataOptions) };
    case 'protect-pdf':
      return { output: await protectPdf(files[0], record.options as ProtectPdfOptions) };
    case 'unlock-pdf':
      return { output: await unlockPdf(files[0], record.options as UnlockPdfOptions) };
    case 'organize-pdf':
      return { output: await organizePdf(files[0], record.options as OrganizePdfOptions) };
    case 'redact-pdf':
      return { output: await redactPdf(files[0], record.options as RedactPdfOptions) };
    case 'compare-pdf':
      return { output: await comparePdfs(files) };
    case 'repair-pdf':
      return { output: await repairPdf(files[0]) };
    case 'pdf-to-pdfa':
      return { output: await pdfToPdfA(files[0], record.options as PdfToPdfAOptions) };
    case 'pdf-to-word':
      return { output: await pdfToWord(files[0]) };
    case 'pdf-to-excel':
      return { output: await pdfToExcel(files[0]) };
    case 'pdf-to-ppt':
      return { output: await pdfToPpt(files[0]) };
    case 'office-to-pdf':
      return { output: await officeToPdf(files[0]) };
    case 'html-to-pdf':
      return { output: await htmlToPdf(files[0], record.options as HtmlToPdfOptions) };
    case 'ocr-pdf':
      return { output: await ocrPdf(files[0], record.options as OcrPdfOptions) };
  }
}

function withJobTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new AppError(
          'Processing timed out on this file. Try splitting or compressing smaller batches.',
          408,
          'JOB_TIMEOUT',
        ),
      );
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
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

    const { output: result, meta } = await withJobTimeout(
      execute(record, files),
      config.jobTimeoutMs,
    );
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
