import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import {
  authenticateToken,
  checkQuota,
  extractSessionToken,
  recordUsage,
  subjectKeyFor,
} from '../accounts/service';
import { config } from '../config';
import { AppError } from '../errors';
import { logger, serializeError } from '../logger';
import {
  createJob,
  deleteJobNow,
  getJobDownload,
  getPublicJob,
} from '../pipeline';
import { isToolName, parseToolOptions } from '../pipeline/options';
import { scanUploads } from '../security/scan';
import { requireFiles } from '../utils/files';
import { asyncHandler } from './pdf.routes';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.maxFileSizeBytes,
    files: config.maxFiles,
    fields: 20,
    fieldSize: 16 * 1024,
  },
});

const createLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  limit: config.jobCreateRateLimitMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many jobs. Please try again in a few minutes.' },
});

const statusLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  limit: config.jobStatusRateLimitMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many status requests. Please slow down.' },
});

function jobIdParam(value: string | string[]): string {
  return Array.isArray(value) ? (value[0] ?? '') : value;
}

export const jobsRouter = Router();

jobsRouter.post(
  '/',
  createLimiter,
  upload.array('files', config.maxFiles),
  asyncHandler(async (req, res) => {
    const rawTool = req.body?.tool;
    if (!isToolName(rawTool)) throw new AppError('Unknown tool.', 400, 'UNKNOWN_TOOL');

    const files = requireFiles(req.files, rawTool === 'merge' || rawTool === 'compare-pdf' ? 2 : 1);
    const token = extractSessionToken(req.header('authorization'), req.header('cookie'));
    const user = await authenticateToken(token);
    if (!user && config.requireAuthForJobs) {
      throw new AppError('Sign in to create jobs.', 401, 'AUTH_REQUIRED');
    }
    const subjectKey = subjectKeyFor(user, req.ip);
    await checkQuota(subjectKey);
    await scanUploads(files);
    const options = parseToolOptions(rawTool, req.body);
    const { job, ownerToken } = await createJob({ tool: rawTool, files, options });
    await recordUsage(
      subjectKey,
      files.reduce((sum, file) => sum + file.size, 0),
    ).catch((error) => {
      logger.error('quota.recordFailed', { subjectKey, error: serializeError(error) });
    });
    res.status(202).json({ job, ownerToken });
  }),
);

jobsRouter.get(
  '/:id',
  statusLimiter,
  asyncHandler(async (req, res) => {
    const job = await getPublicJob(jobIdParam(req.params.id), req.header('x-job-token'));
    if (!job) throw new AppError('Job not found or expired.', 404, 'JOB_NOT_FOUND');
    res.json(job);
  }),
);

jobsRouter.get(
  '/:id/download',
  statusLimiter,
  asyncHandler(async (req, res) => {
    const { record, stream } = await getJobDownload(
      jobIdParam(req.params.id),
      req.header('x-job-token'),
    );
    if (!record.output) throw new AppError('Download is unavailable.', 404, 'JOB_NOT_FOUND');

    res.setHeader('Content-Type', record.output.mime);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${record.output.name.replace(/["\r\n]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(record.output.name)}`,
    );
    res.setHeader('Content-Length', String(record.output.size));
    res.setHeader('Cache-Control', 'private, no-store');
    if (typeof record.meta?.originalSize === 'number') {
      res.setHeader('X-PDFly-Original-Size', String(record.meta.originalSize));
    }
    if (typeof record.meta?.optimized === 'boolean') {
      res.setHeader('X-PDFly-Optimized', String(record.meta.optimized));
    }
    if (typeof record.meta?.replacedImages === 'number') {
      res.setHeader('X-PDFly-Images-Optimized', String(record.meta.replacedImages));
    }
    stream.on('error', (error) => {
      logger.error('job.download.failed', {
        jobId: record.id,
        error: serializeError(error),
      });
      res.destroy(error);
    });
    stream.pipe(res);
  }),
);

jobsRouter.delete(
  '/:id',
  statusLimiter,
  asyncHandler(async (req, res) => {
    const deleted = await deleteJobNow(jobIdParam(req.params.id), req.header('x-job-token'));
    if (!deleted) throw new AppError('Job not found or already deleted.', 404, 'JOB_NOT_FOUND');
    res.status(204).end();
  }),
);
