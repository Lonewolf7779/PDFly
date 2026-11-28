import { Router, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config';
import { AppError } from '../errors';
import { pdfJobs } from '../jobs';
import { compressPdf, type CompressionLevel } from '../services/compress.service';
import {
  imagesToPdf,
  mergePdfs,
  rotatePdf,
  splitPdf,
  type OutputFile,
  type UploadedFile,
} from '../services/pdf.service';
import { scanUploads } from '../security/scan';
import { requireFiles } from '../utils/files';
import { zipFiles } from '../utils/zip';

export const asyncHandler =
  (handler: RequestHandler): RequestHandler =>
  (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };

function makeUploader(kind: 'pdf' | 'image') {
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
      const accepted = kind === 'pdf' ? pdfOk(file) : imageOk(file);
      if (!accepted) {
        callback(new AppError(`Only ${kind === 'pdf' ? 'PDF' : 'JPEG, PNG or WebP'} files are accepted.`, 415));
        return;
      }
      callback(null, true);
    },
  });
}

const uploads = { pdf: makeUploader('pdf'), image: makeUploader('image') };

export const pdfUpload = uploads.pdf;

const splitSchema = z.object({
  mode: z.enum(['pages', 'ranges']).default('pages'),
  selection: z.string().trim().max(4000).default(''),
});
const rotateSchema = z.object({
  degrees: z.coerce.number().refine((value) => [90, 180, 270].includes(value), {
    message: 'Choose 90, 180 or 270 degrees.',
  }) as unknown as z.ZodType<90 | 180 | 270>,
  selection: z.string().trim().max(4000).default(''),
});
const compressSchema = z.object({
  level: z.enum(['light', 'balanced', 'strong']).default('balanced'),
});
const imageSchema = z.object({
  pageSize: z.enum(['fit', 'a4', 'letter']).default('a4'),
  orientation: z.enum(['auto', 'portrait', 'landscape']).default('auto'),
  margin: z.coerce.number().min(0).max(72).default(24),
  quality: z.coerce.number().min(40).max(100).default(85),
});

function parseOptions<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.output<T> {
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

function toUploaded(files: Express.Multer.File[]): UploadedFile[] {
  return files.map((file) => ({
    originalname: file.originalname,
    buffer: file.buffer,
    mimetype: file.mimetype,
  }));
}

export const pdfRouter = Router();

pdfRouter.post(
  '/merge',
  uploads.pdf.array('files', config.maxFiles),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.files, 2);
    await scanUploads(uploaded);
    const files = toUploaded(uploaded);
    const output = await pdfJobs.run('pdf.merge', () => mergePdfs(files));
    sendFile(res, output);
  }),
);

pdfRouter.post(
  '/split',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(splitSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    const data = await pdfJobs.run('pdf.split', async () =>
      zipFiles(await splitPdf(file, options)),
    );
    sendFile(res, {
      name: 'pdfly-split-pages.zip',
      mime: 'application/zip',
      data,
    });
  }),
);

pdfRouter.post(
  '/compress',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(compressSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    const result = await pdfJobs.run('pdf.compress', () =>
      compressPdf(file, options.level as CompressionLevel),
    );
    res.setHeader('X-PDFly-Original-Size', String(result.originalSize));
    res.setHeader('X-PDFly-Images-Optimized', String(result.replacedImages));
    res.setHeader('X-PDFly-Optimized', String(result.optimized));
    sendFile(res, {
      name: 'pdfly-compressed.pdf',
      mime: 'application/pdf',
      data: result.data,
    });
  }),
);

pdfRouter.post(
  '/rotate',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(rotateSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.rotate', () => rotatePdf(file, options)));
  }),
);

pdfRouter.post(
  '/images-to-pdf',
  uploads.image.array('files', config.maxFiles),
  asyncHandler(async (req, res) => {
    const options = parseOptions(imageSchema, req.body);
    const uploaded = requireFiles(req.files, 1);
    await scanUploads(uploaded);
    const files = toUploaded(uploaded);
    const output = await pdfJobs.run('pdf.images-to-pdf', () => imagesToPdf(files, options));
    sendFile(res, output);
  }),
);
