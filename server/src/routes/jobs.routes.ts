import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import {
  computeRequestFingerprint,
  executeWithIdempotency,
  parseIdempotencyKey,
  releaseQuota,
  reserveQuota,
} from '../accounts/service';
import { config } from '../config';
import { AppError } from '../errors';
import { logger, serializeError } from '../logger';
import {
  requireProcessingAccess,
  resolveRequestAuth,
  stripClientIdentityFields,
} from '../middleware/access';
import {
  createJob,
  toPublicJob,
  deleteJobNow,
  getJobDownload,
  getPublicJob,
  validateJobFiles,
} from '../pipeline';
import { durable } from '../operations/ledger';
import { submitJob } from '../operations/jobs';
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
  requireProcessingAccess,
  upload.array('files', config.maxFiles),
  asyncHandler(async (req, res) => {
    stripClientIdentityFields(req.body);
    const rawTool = req.body?.tool;
    if (!isToolName(rawTool)) throw new AppError('Unknown tool.', 400, 'UNKNOWN_TOOL');

    const files = requireFiles(req.files, rawTool === 'merge' || rawTool === 'compare-pdf' ? 2 : 1);
    const { user, subjectKey } = await resolveRequestAuth(req, res);
    if (!user && config.requireAuthForJobs) {
      throw new AppError('Sign in to create jobs.', 401, 'AUTH_REQUIRED');
    }

    const options = parseToolOptions(rawTool, req.body);
    validateJobFiles(rawTool, files);

    const idempotencyKey = parseIdempotencyKey(
      req.header('idempotency-key') ?? req.header('x-idempotency-key'),
    );
    const fingerprint = computeRequestFingerprint(`job:${rawTool}`, files, options);
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);

    if (durable) {
      await scanUploads(files);
      const created = await submitJob({ tool:rawTool, files, options, ownerUserId:user?.id,
        subject:subjectKey, fingerprint, key:idempotencyKey, replayProof:req.header('x-job-token') });
      res.status(202).json({job:toPublicJob(created.record),ownerToken:created.ownerToken});
      return;
    }

    const created = await executeWithIdempotency<Awaited<ReturnType<typeof createJob>>>({
      subjectKey,
      scope: `async:${rawTool}`,
      idempotencyKey,
      fingerprint,
      onReplay: cached => {
        if (!user && (!req.header('x-job-token') || req.header('x-job-token') !== cached.ownerToken))
          throw new AppError('Anonymous replay requires the original job token.',403,'REPLAY_AUTH_REQUIRED');
      },
      run: async () => {
        await scanUploads(files);
        const reservation = await reserveQuota(subjectKey, totalBytes);
        try {
          return await createJob({
            tool: rawTool,
            files,
            options,
            ownerUserId: user?.id,
            quotaReservation: reservation,
          });
        } catch (error) {
          await releaseQuota(reservation).catch(() => undefined);
          throw error;
        }
      },
    });

    res.status(202).json(created);
  }),
);

jobsRouter.get(
  '/:id',
  statusLimiter,
  asyncHandler(async (req, res) => {
    const { user } = await resolveRequestAuth(req, res);
    const job = await getPublicJob(jobIdParam(req.params.id), req.header('x-job-token'), user);
    if (!job) throw new AppError('Job not found or expired.', 404, 'JOB_NOT_FOUND');
    res.json(job);
  }),
);

jobsRouter.get(
  '/:id/download',
  statusLimiter,
  asyncHandler(async (req, res) => {
    const { user } = await resolveRequestAuth(req, res);
    const { record, stream } = await getJobDownload(
      jobIdParam(req.params.id),
      req.header('x-job-token'),
      user,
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
    const { user } = await resolveRequestAuth(req, res);
    const deleted = await deleteJobNow(
      jobIdParam(req.params.id),
      req.header('x-job-token'),
      user,
    );
    if (!deleted) throw new AppError('Job not found or already deleted.', 404, 'JOB_NOT_FOUND');
    res.status(204).end();
  }),
);
