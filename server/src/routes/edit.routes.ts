import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { AppError } from '../errors';
import { documentExecutionService } from '../execution';
import {
  executeAuthorizedProcessing,
  requireProcessingAccess,
  stripClientIdentityFields,
} from '../middleware/access';
import type { EditOperations, PageSpec } from '../services/editor.service';
import { requireFiles } from '../utils/files';
import { asyncHandler, pdfUpload, sendFile } from './pdf.routes';

export const editRouter = Router();

function parseJson<T>(raw: unknown, label: string): T {
  if (typeof raw !== 'string' || !raw.trim()) throw new AppError(`Missing ${label}.`);
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new AppError(`${label} is not valid JSON.`);
  }
}

const renderSchema = z.object({
  dpi: z.coerce.number().min(72).max(150).default(110),
});

const inspectTextSchema = z.object({
  pageIndexes: z.preprocess((v) => {
    if (typeof v === 'string') {
      try { const parsed = JSON.parse(v); return parsed; } catch { return v.split(',').map((s) => s.trim()).filter(Boolean); }
    }
    return v;
  }, z.array(z.coerce.number().int().min(0).max(10000)).max(50).optional()),
  maxRefs: z.coerce.number().int().min(1).max(2000).optional(),
});

editRouter.post(
  '/preflight',
  requireProcessingAccess,
  pdfUpload.single('file'),
  asyncHandler(async (req, res) => {
    stripClientIdentityFields(req.body);
    const files = requireFiles(req.file ? [req.file] : [], 1);
    const execFile = {
      originalname: files[0].originalname,
      buffer: files[0].buffer,
      mimetype: files[0].mimetype,
    };

    const { preflight } = await executeAuthorizedProcessing(req, res, {
      operation: 'edit-preflight',
      files,
      options: {},
      run: (signal, ctx) =>
        documentExecutionService.executeEditPreflight({
          subjectKey: ctx.subjectKey,
          operation: 'edit-preflight',
          files: [execFile],
          timeoutMs: config.jobTimeoutMs,
          signal,
        }),
    });

    res.setHeader('Cache-Control', 'no-store');
    res.json({ preflight });
  }),
);

editRouter.post(
  '/render',
  requireProcessingAccess,
  pdfUpload.single('file'),
  asyncHandler(async (req, res) => {
    stripClientIdentityFields(req.body);
    if (!config.enableLegacyEditRender) {
      throw new AppError(
        'Legacy server-side editor rendering is retired in production. Use PDFly browser-native PDF.js rendering.',
        410,
        'LEGACY_RENDER_RETIRED',
      );
    }
    const parsed = renderSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? 'Invalid render options.');
    const options = parsed.data;
    const files = requireFiles(req.file ? [req.file] : [], 1);
    const pages = req.body?.pages ? parseJson<PageSpec[]>(req.body.pages, 'Pages') : undefined;
    const execFile = {
      originalname: files[0].originalname,
      buffer: files[0].buffer,
      mimetype: files[0].mimetype,
    };

    const { pages: rendered, preflight } = await executeAuthorizedProcessing(req, res, {
      operation: 'edit-render',
      files,
      options: { dpi: options.dpi, pages },
      run: (signal, ctx) =>
        documentExecutionService.executeEditRender({
          subjectKey: ctx.subjectKey,
          operation: 'edit-render',
          files: [execFile],
          options: { dpi: options.dpi, pages },
          timeoutMs: config.jobTimeoutMs,
          signal,
        }),
    });

    res.setHeader('Cache-Control', 'no-store');
    res.json({ pageCount: rendered.length, pages: rendered, preflight });
  }),
);

editRouter.post(
  '/inspect-text',
  requireProcessingAccess,
  pdfUpload.single('file'),
  asyncHandler(async (req, res) => {
    stripClientIdentityFields(req.body);
    const files = requireFiles(req.file ? [req.file] : [], 1);
    const parsed = inspectTextSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? 'Invalid inspection options.');
    const options = parsed.data;
    const execFile = {
      originalname: files[0].originalname,
      buffer: files[0].buffer,
      mimetype: files[0].mimetype,
    };
    const { inspection } = await executeAuthorizedProcessing(req, res, {
      operation: 'edit-inspect-text',
      files,
      options,
      run: (signal, ctx) =>
        documentExecutionService.executeEditInspectText({
          subjectKey: ctx.subjectKey,
          operation: 'edit-inspect-text',
          files: [execFile],
          options,
          timeoutMs: config.jobTimeoutMs,
          signal,
        }),
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json(inspection);
  }),
);

const genuineTextReplacementSchema = z.object({
  sourceRef: z.object({
    version: z.literal(1),
    documentFingerprint: z.string().regex(/^[a-f0-9]{64}$/i),
    pageIndex: z.number().int().min(0).max(10000),
    pageRefTag: z.string().min(1).max(64),
    streamRefTag: z.string().min(1).max(64),
    streamIndex: z.number().int().min(0).max(100000),
    operatorIndex: z.number().int().min(0).max(1000000),
    operatorTokenStart: z.number().int().min(0).max(100000000),
    operatorTokenEnd: z.number().int().min(0).max(100000000),
    stringTokenStart: z.number().int().min(0).max(100000000),
    stringTokenEnd: z.number().int().min(0).max(100000000),
    originalEncodedHex: z.string().regex(/^[a-f0-9]*$/i).max(4096),
    originalText: z.string().max(2048),
    fontResourceName: z.string().min(1).max(256),
    fontRefTag: z.string().min(1).max(64).optional(),
    fontSize: z.number().positive().max(1000),
    textState: z.object({ tc: z.number(), tw: z.number(), tz: z.number(), ts: z.number() }),
    replacementEligible: z.boolean().optional(),
    unsupportedReasonCode: z.string().max(64).nullable().optional(),
  }).strict(),
  replacementText: z.string().max(512),
}).strict();

const applySchema = z.object({
  pages: z.array(z.any()).min(1).max(60),
  annotations: z.array(z.any()).optional(),
  genuineTextReplacements: z.array(genuineTextReplacementSchema).max(50).optional(),
}).passthrough();

editRouter.post(
  '/apply',
  requireProcessingAccess,
  pdfUpload.single('file'),
  asyncHandler(async (req, res) => {
    stripClientIdentityFields(req.body);
    const files = requireFiles(req.file ? [req.file] : [], 1);
    const operations = parseJson<EditOperations>(req.body?.operations, 'Operations');
    const parsed = applySchema.safeParse(operations);
    if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? 'Invalid operations.');
    const execFile = {
      originalname: files[0].originalname,
      buffer: files[0].buffer,
      mimetype: files[0].mimetype,
    };

    const { output } = await executeAuthorizedProcessing(req, res, {
      operation: 'edit-apply',
      files,
      options: operations,
      run: (signal, ctx) =>
        documentExecutionService.executeFile({
          subjectKey: ctx.subjectKey,
          operation: 'edit-apply',
          files: [execFile],
          options: { operations },
          timeoutMs: config.jobTimeoutMs,
          signal,
        }),
    });

    sendFile(res, output);
  }),
);
