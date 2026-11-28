import { Router, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config';
import { AppError } from '../errors';
import { pdfJobs } from '../jobs';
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
} from '../pipeline/options';
import {
  comparePdfs,
  organizePdf,
  pdfToPdfA,
  protectPdf,
  redactPdf,
  repairPdf,
  unlockPdf,
} from '../services/advanced-pdf.service';
import { compressPdf, type CompressionLevel } from '../services/compress.service';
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
import { scanUploads } from '../security/scan';
import { requireFiles } from '../utils/files';
import { zipFiles } from '../utils/zip';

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
      compressPdf(file, options.level as CompressionLevel, options.targetKb),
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

pdfRouter.post(
  '/pdf-to-images',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(pdfToImagesSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.to-images', () => pdfToImages(file, options)));
  }),
);

pdfRouter.post(
  '/watermark',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(watermarkSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.watermark', () => watermarkPdf(file, options)));
  }),
);

pdfRouter.post(
  '/page-numbers',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(pageNumbersSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.page-numbers', () => addPageNumbers(file, options)));
  }),
);

pdfRouter.post(
  '/remove-pages',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(removePagesSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.remove-pages', () => removePagesPdf(file, options)));
  }),
);

pdfRouter.post(
  '/extract-pages',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(extractPagesSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.extract-pages', () => extractPagesPdf(file, options)));
  }),
);

pdfRouter.post(
  '/flatten',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(flattenSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.flatten', () => flattenPdf(file, options)));
  }),
);

pdfRouter.post(
  '/crop-pdf',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(cropPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.crop-pdf', () => cropPdfMargins(file, options)));
  }),
);

pdfRouter.post(
  '/header-footer',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(headerFooterSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.header-footer', () => addHeaderFooterPdf(file, options)));
  }),
);

pdfRouter.post(
  '/pdf-to-text',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(pdfToTextSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.pdf-to-text', () => pdfToText(file, options)));
  }),
);

pdfRouter.post(
  '/metadata',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(metadataSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.metadata', () => editMetadataPdf(file, options)));
  }),
);

pdfRouter.post(
  '/protect-pdf',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(protectPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.protect', () => protectPdf(file, options)));
  }),
);

pdfRouter.post(
  '/unlock-pdf',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(unlockPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.unlock', () => unlockPdf(file, options)));
  }),
);

pdfRouter.post(
  '/organize-pdf',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(organizePdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.organize', () => organizePdf(file, options)));
  }),
);

pdfRouter.post(
  '/redact-pdf',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(redactPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.redact', () => redactPdf(file, options)));
  }),
);

pdfRouter.post(
  '/compare-pdf',
  uploads.pdf.array('files', 2),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.files, 2);
    await scanUploads(uploaded);
    const files = toUploaded(uploaded);
    sendFile(res, await pdfJobs.run('pdf.compare', () => comparePdfs(files)));
  }),
);

pdfRouter.post(
  '/repair-pdf',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.repair', () => repairPdf(file)));
  }),
);

pdfRouter.post(
  '/pdf-to-pdfa',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(pdfToPdfASchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.pdfa', () => pdfToPdfA(file, options)));
  }),
);

pdfRouter.post(
  '/pdf-to-word',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.to-word', () => pdfToWord(file)));
  }),
);

pdfRouter.post(
  '/pdf-to-excel',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.to-excel', () => pdfToExcel(file)));
  }),
);

pdfRouter.post(
  '/pdf-to-ppt',
  uploads.pdf.single('file'),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.to-ppt', () => pdfToPpt(file)));
  }),
);

pdfRouter.post(
  '/office-to-pdf',
  uploads.any.single('file'),
  asyncHandler(async (req, res) => {
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.office-to-pdf', () => officeToPdf(file)));
  }),
);

pdfRouter.post(
  '/html-to-pdf',
  uploads.any.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(htmlToPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.html-to-pdf', () => htmlToPdf(file, options)));
  }),
);

pdfRouter.post(
  '/ocr-pdf',
  uploads.any.single('file'),
  asyncHandler(async (req, res) => {
    const options = parseOptions(ocrPdfSchema, req.body);
    const uploaded = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(uploaded);
    const file = toUploaded(uploaded)[0];
    sendFile(res, await pdfJobs.run('pdf.ocr', () => ocrPdf(file, options)));
  }),
);
