import { checkAccountsHealth } from './accounts/service';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import compression from 'compression';
import cors from 'cors';
import express, { type ErrorRequestHandler, type Request } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { config } from './config';
import { AppError } from './errors';
import { pdfJobs } from './jobs';
import { logger, serializeError } from './logger';
import {
  metricsTokenMatches,
  recordHttpRequest,
  recordUploadBytes,
  renderMetrics,
  setRuntimeGauges,
} from './metrics';
import { checkPipelineHealth } from './pipeline';
import { authRouter } from './routes/auth.routes';
import { editRouter } from './routes/edit.routes';
import { jobsRouter } from './routes/jobs.routes';
import { asyncHandler, pdfRouter } from './routes/pdf.routes';
import { checkScanHealth } from './security/scan';

function metricRoute(req: Request): string {
  if (req.route && typeof req.route.path === 'string') {
    const path = req.route.path === '/' ? '' : req.route.path;
    return `${req.baseUrl}${path}` || '/';
  }
  return (req.originalUrl.split('?')[0] || '/')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/[0-9a-f]{32,}/gi, '/:id');
}

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use((req, res, next) => {
    const incoming = req.header('x-request-id');
    const requestId =
      incoming && /^[A-Za-z0-9._-]{1,100}$/.test(incoming) ? incoming : randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const requestPath = req.originalUrl.split('?')[0];
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
      logger.info('request.complete', {
        requestId,
        method: req.method,
        path: requestPath,
        status: res.statusCode,
        durationMs,
      });
      recordHttpRequest(req.method, metricRoute(req), res.statusCode, durationMs);
    });
    next();
  });
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'blob:'],
          fontSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          workerSrc: ["'self'", 'blob:'],
          manifestSrc: ["'self'"],
        },
      },
    }),
  );
  app.use(
    cors({
      origin: config.isProduction
        ? config.clientOrigin.split(',').map((origin) => origin.trim())
        : true,
    }),
  );
  app.use(compression());
  app.use(express.json({ limit: '32kb' }));

  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const raw = req.headers['content-length'];
    if (raw) {
      const length = Number(raw);
      if (Number.isFinite(length)) recordUploadBytes(length);
      if (Number.isFinite(length) && length > config.maxTotalUploadBytes) {
        res.status(413).json({
          error: `Total upload must be smaller than ${Math.round(config.maxTotalUploadBytes / (1024 * 1024))} MB.`,
          code: 'PAYLOAD_TOO_LARGE',
        });
        return;
      }
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'pdfly', uptime: Math.round(process.uptime()) });
  });
  app.get(
    '/api/ready',
    asyncHandler(async (_req, res) => {
      const memory = process.memoryUsage();
      const jobs = pdfJobs.stats();
      const [health, security, accountsHealthy] = await Promise.all([
        checkPipelineHealth(),
        checkScanHealth(),
        checkAccountsHealth(),
      ]);
      const durable =
        config.queueDriver === 'redis' &&
        config.storageDriver === 's3' &&
        Boolean(config.databaseUrl);
      const requirementsMet = !config.requireDurableInfra || durable;
      const overloaded = jobs.queued >= jobs.maxQueued;
      const ready =
        requirementsMet &&
        !overloaded &&
        health.queue &&
        health.storage &&
        security.healthy &&
        accountsHealthy;
      res.status(ready ? 200 : 503).json({
        status: ready ? 'ok' : 'degraded',
        service: 'pdfly',
        checks: {
          memoryRssMb: Math.round(memory.rss / (1024 * 1024)),
          jobs,
          pipeline: {
            queue: config.queueDriver,
            storage: config.storageDriver,
            durable,
            required: config.requireDurableInfra,
            health,
          },
          security,
          accounts: {
            driver: config.databaseUrl ? 'postgres' : 'memory',
            healthy: accountsHealthy,
          },
        },
      });
    }),
  );

  if (config.metricsEnabled) {
    app.get('/api/metrics', (req, res) => {
      const authorization = req.header('authorization') ?? '';
      const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
      const provided = req.header('x-metrics-token') ?? bearer;
      const authorized = config.metricsToken
        ? Boolean(provided) && metricsTokenMatches(provided, config.metricsToken)
        : !config.isProduction;
      if (!authorized) {
        res.status(404).json({ error: 'Endpoint not found.' });
        return;
      }

      const stats = pdfJobs.stats();
      setRuntimeGauges({
        memoryRssBytes: process.memoryUsage().rss,
        syncJobsActive: stats.active,
        syncJobsQueued: stats.queued,
        syncJobsMaxConcurrent: stats.maxConcurrent,
        syncJobsMaxQueued: stats.maxQueued,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.send(renderMetrics());
    });
  }

  app.use('/api/auth', authRouter);
  app.use('/api/jobs', jobsRouter);

  app.use(
    '/api',
    rateLimit({
      windowMs: config.rateLimitWindowMs,
      limit: config.rateLimitMax,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'Too many requests. Please try again in a few minutes.' },
    }),
  );

  app.use('/api', pdfRouter);
  app.use('/api/edit', editRouter);

  if (fs.existsSync(config.clientDist)) {
    app.use(
      express.static(config.clientDist, {
        index: false,
        maxAge: '1y',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
      res.sendFile(path.join(config.clientDist, 'index.html'));
    });
  }

  app.use((_req, res) => {
    res.status(404).json({ error: 'Endpoint not found.' });
  });

  const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
    void _next;
    if (error instanceof AppError) {
      if (error.code === 'QUEUE_FULL') res.setHeader('Retry-After', '5');
      if (error.code === 'QUOTA_EXCEEDED') res.setHeader('Retry-After', '2592000');
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    if (error?.name === 'MulterError') {
      const message =
        error.code === 'LIMIT_FILE_SIZE'
          ? `Files must be smaller than ${Math.round(config.maxFileSizeBytes / (1024 * 1024))} MB.`
          : error.code === 'LIMIT_FILE_COUNT'
            ? `You can upload up to ${config.maxFiles} files at a time.`
            : 'Invalid upload. Please check your files and try again.';
      res.status(413).json({ error: message, code: 'UPLOAD_ERROR' });
      return;
    }
    if (error?.type === 'entity.too.large') {
      res.status(413).json({ error: 'Request is too large.', code: 'PAYLOAD_TOO_LARGE' });
      return;
    }

    logger.error('request.failed', {
      requestId: res.locals.requestId,
      method: req.method,
      path: req.path,
      error: serializeError(error),
    });
    res.status(500).json({
      error: 'Something went wrong while processing your file. Please try again.',
      code: 'INTERNAL_ERROR',
    });
  };
  app.use(errorHandler);

  return app;
}
