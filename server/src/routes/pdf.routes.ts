import { Router, type Request, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config';
import { AppError } from '../errors';
import { documentExecutionService, type ExecutionInputFile } from '../execution';
import {
  executeAuthorizedProcessing,
  requireProcessingAccess,
  stripClientIdentityFields,
} from '../middleware/access';
import {
  compressSchema,
  cropPdfSchema,
  extractPagesSchema,
  flattenSchema,
  headerFooterSchema,
  htmlToPdfSchema,
  imageSchema,
  metadataSchema,
  ocrPdfSchema,
  organizePdfSchema,
  pageNumbersSchema,
  pdfToImagesSchema,
  pdfToPdfASchema,
  pdfToTextSchema,
  protectPdfSchema,
  redactPdfSchema,
  removePagesSchema,
  rotateSchema,
  splitSchema,
  unlockPdfSchema,
  watermarkSchema,
  type ToolName,
} from '../pipeline/options';
import { extractJobSecrets } from '../pipeline/secrets';
import type { OutputFile } from '../services/pdf.service';
import { requireFiles } from '../utils/files';

export const asyncHandler =
  (handler: RequestHandler): RequestHandler =>
  (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };

function makeUploader(kind: 'pdf' | 'image' | 'any') {
  const pdfOk = (file: Express.Multer.File) =>
    file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname);
  const imageOk = (file: Express.Multer.File) =>
    /^image\/(jpeg|png|webp)$/.test(file.mimetype) ||
    /\.(jpe?g|png|webp)$/i.test(file.originalname);

  return multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: config.maxFileSizeBytes,
      files: config.maxFiles,
      fields: 20,
      fieldSize: 16 * 1024,
    },
    fileFilter: (_req, file, callback) => {
      if (kind === 'any') {
        callback(null, true);
        return;
      }
      const accepted = kind === 'pdf' ? pdfOk(file) : imageOk(file);
      if (!accepted) {
        callback(new AppError(`Only ${kind === 'pdf' ? 'PDF' : 'JPEG, PNG or WebP'} files are accepted.`, 415));
        return;
      }
      callback(null, true);
    },
  });
}

const uploads = {
  pdf: makeUploader('pdf'),
  image: makeUploader('image'),
  any: makeUploader('any'),
};

export const pdfUpload = uploads.pdf;

function parseOptions<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.output<T> {
  stripClientIdentityFields(raw);
  const result = schema.safeParse(raw ?? {});
  if (!result.success) {
    throw new AppError(result.error.issues[0]?.message ?? 'Invalid options.');
  }
  return result.data;
}

export function sendFile(res: Response, file: OutputFile): void {
  res.setHeader('Content-Type', file.mime);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${file.name.replace(/["\r\n]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
  );
  res.setHeader('Content-Length', String(file.data.length));
  res.setHeader('Cache-Control', 'no-store');
  res.send(file.data);
}

function toExecutionFiles(files: Express.Multer.File[]): ExecutionInputFile[] {
  return files.map((file) => ({
    originalname: file.originalname,
    buffer: file.buffer,
    mimetype: file.mimetype,
  }));
}

async function runSyncToolEndpoint(
  req: Request,
  res: Response,
  params: {
    tool: ToolName;
    uploaded: Express.Multer.File[];
    options?: unknown;
  },
): Promise<void> {
  if (params.tool === 'pdf-to-pdfa') {
    throw new AppError(
      'PDF to PDF/A conversion is temporarily unavailable while full ISO 19005 archival compliance (font embedding, ICC OutputIntents, and veraPDF validation) is being completed.',
      503,
      'PDFA_TEMPORARILY_DISABLED',
    );
  }

  const { scrubbedOptions, secrets } = extractJobSecrets(params.options);
  const execFiles = toExecutionFiles(params.uploaded);

  const { output, meta } = await executeAuthorizedProcessing(req, res, {
    operation: params.tool,
    files: params.uploaded,
    options: params.options,
    run: (signal, ctx) =>
      documentExecutionService.executeFile({
        subjectKey: ctx.subjectKey,
        operation: params.tool,
        files: execFiles,
        options: scrubbedOptions,
        secrets,
        timeoutMs: config.jobTimeoutMs,
        signal,
      }),
  });

  if (typeof meta?.originalSize === 'number') {
    res.setHeader('X-PDFly-Original-Size', String(meta.originalSize));
  }
  if (typeof meta?.replacedImages === 'number') {
    res.setHeader('X-PDFly-Images-Optimized', String(meta.replacedImages));
  }
  if (typeof meta?.optimized === 'boolean') {
    res.setHeader('X-PDFly-Optimized', String(meta.optimized));
  }
  sendFile(res, output);
}

export const pdfRouter = Router();

pdfRouter.post(
  '/merge',
  requireProcessingAccess,
  uploads.pdf.array('files', config.maxFiles),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.files, 2);
    await runSyncToolEndpoint(req, res, { tool: 'merge', uploaded });
  }),
);

pdfRouter.post(
  '/split',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(splitSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'split', uploaded, options });
  }),
);

pdfRouter.post(
  '/compress',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(compressSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'compress', uploaded, options });
  }),
);

pdfRouter.post(
  '/rotate',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(rotateSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'rotate', uploaded, options });
  }),
);

pdfRouter.post(
  '/images-to-pdf',
  requireProcessingAccess,
  uploads.image.array('files', config.maxFiles),
  asyncHandler(async (req, res) => {
    const options = parseOptions(imageSchema, req.body);
    const uploaded = requireFiles(req.files, 1);
    await runSyncToolEndpoint(req, res, { tool: 'images-to-pdf', uploaded, options });
  }),
);

pdfRouter.post(
  '/pdf-to-images',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(pdfToImagesSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'pdf-to-images', uploaded, options });
  }),
);

pdfRouter.post(
  '/watermark',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(watermarkSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'watermark', uploaded, options });
  }),
);

pdfRouter.post(
  '/page-numbers',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(pageNumbersSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'page-numbers', uploaded, options });
  }),
);

pdfRouter.post(
  '/remove-pages',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(removePagesSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'remove-pages', uploaded, options });
  }),
);

pdfRouter.post(
  '/extract-pages',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(extractPagesSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'extract-pages', uploaded, options });
  }),
);

pdfRouter.post(
  '/flatten',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(flattenSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'flatten', uploaded, options });
  }),
);

pdfRouter.post(
  '/crop-pdf',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(cropPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'crop-pdf', uploaded, options });
  }),
);

pdfRouter.post(
  '/header-footer',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(headerFooterSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'header-footer', uploaded, options });
  }),
);

pdfRouter.post(
  '/pdf-to-text',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(pdfToTextSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'pdf-to-text', uploaded, options });
  }),
);

pdfRouter.post(
  '/metadata',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(metadataSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'metadata', uploaded, options });
  }),
);

pdfRouter.post(
  '/protect-pdf',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(protectPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'protect-pdf', uploaded, options });
  }),
);

pdfRouter.post(
  '/unlock-pdf',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(unlockPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'unlock-pdf', uploaded, options });
  }),
);

pdfRouter.post(
  '/organize-pdf',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(organizePdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'organize-pdf', uploaded, options });
  }),
);

pdfRouter.post(
  '/redact-pdf',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(redactPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'redact-pdf', uploaded, options });
  }),
);

pdfRouter.post(
  '/compare-pdf',
  requireProcessingAccess,
  uploads.pdf.array('files', 2),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.files, 2);
    await runSyncToolEndpoint(req, res, { tool: 'compare-pdf', uploaded });
  }),
);

pdfRouter.post(
  '/repair-pdf',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'repair-pdf', uploaded });
  }),
);

pdfRouter.post(
  '/pdf-to-pdfa',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(pdfToPdfASchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'pdf-to-pdfa', uploaded, options });
  }),
);

pdfRouter.post(
  '/pdf-to-word',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'pdf-to-word', uploaded });
  }),
);

pdfRouter.post(
  '/pdf-to-excel',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'pdf-to-excel', uploaded });
  }),
);

pdfRouter.post(
  '/pdf-to-ppt',
  requireProcessingAccess,
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'pdf-to-ppt', uploaded });
  }),
);

pdfRouter.post(
  '/office-to-pdf',
  requireProcessingAccess,
  uploads.any.single('file'),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'office-to-pdf', uploaded });
  }),
);

pdfRouter.post(
  '/html-to-pdf',
  requireProcessingAccess,
  uploads.any.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(htmlToPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'html-to-pdf', uploaded, options });
  }),
);

pdfRouter.post(
  '/ocr-pdf',
  requireProcessingAccess,
  uploads.any.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(ocrPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await runSyncToolEndpoint(req, res, { tool: 'ocr-pdf', uploaded, options });
  }),
);
