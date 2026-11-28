import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../errors';
import { pdfJobs } from '../jobs';
import { scanUploads } from '../security/scan';
import { applyEdits, renderPages, type EditOperations, type PageSpec } from '../services/editor.service';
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

editRouter.post(
  '/render',
  pdfUpload.single('file'),
  asyncHandler(async (req, res) => {
    const parsed = renderSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? 'Invalid render options.');
    const options = parsed.data;
    const files = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(files);
    const pages = req.body?.pages ? parseJson<PageSpec[]>(req.body.pages, 'Pages') : undefined;
    const file = { originalname: files[0].originalname, buffer: files[0].buffer, mimetype: files[0].mimetype };
    const rendered = await pdfJobs.run('edit.render', () =>
      renderPages(file, { dpi: options.dpi, pages }),
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ pageCount: rendered.length, pages: rendered });
  }),
);

editRouter.post(
  '/apply',
  pdfUpload.single('file'),
  asyncHandler(async (req, res) => {
    const files = requireFiles(req.file ? [req.file] : [], 1);
    await scanUploads(files);
    const operations = parseJson<EditOperations>(req.body?.operations, 'Operations');
    const file = { originalname: files[0].originalname, buffer: files[0].buffer, mimetype: files[0].mimetype };
    const output = await pdfJobs.run('edit.apply', () => applyEdits(file, operations));
    sendFile(res, output);
  }),
);
