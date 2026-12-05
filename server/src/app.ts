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
import { documentExecutionService } from './execution';
import { logger, serializeError } from './logger';
import {
  metricsTokenMatches,
  recordFeedback,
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

const SEO_TOOL_SLUGS = [
  'edit-pdf',
  'sign-pdf',
  'merge-pdf',
  'split-pdf',
  'compress-pdf',
  'pdf-to-word',
  'pdf-to-excel',
  'pdf-to-powerpoint',
  'word-to-pdf',
  'pdf-to-jpg',
  'jpg-to-pdf',
  'html-to-pdf',
  'pdf-to-text',
  'ocr-pdf',
  'protect-pdf',
  'unlock-pdf',
  'redact-pdf',
  'watermark-pdf',
  'organize-pdf',
  'remove-pages',
  'extract-pages',
  'rotate-pdf',
  'page-numbers',
  'header-footer',
  'crop-pdf',
  'compare-pdf',
  'repair-pdf',
  'flatten-pdf',
  'pdf-to-pdfa',
  'edit-pdf-metadata',
  'privacy',
  'terms',
  'about',
  'contact',
];

function metricRoute(req: Request): string {
  if (req.route && typeof req.route.path === 'string') {
    const routePath = req.route.path === '/' ? '' : req.route.path;
    return `${req.baseUrl}${routePath}` || '/';
  }
  return (req.originalUrl.split('?')[0] || '/')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/[0-9a-f]{32,}/gi, '/:id');
}

export function createApp() {
  const app = express();
  const adsEnabled = Boolean(config.adsensePublisherId);

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use((req, res, next) => {
    const incoming = req.header('x-request-id');
    const requestId =
      incoming && /^[A-Za-z0-9._-]{1,100}$/.test(incoming) ? incoming : randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
      const normalizedRoute = metricRoute(req);
      logger.info('request.complete', {
        requestId,
        method: req.method,
        path: normalizedRoute,
        status: res.statusCode,
        durationMs,
      });
      recordHttpRequest(req.method, normalizedRoute, res.statusCode, durationMs);
    });
    next();
  });
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: adsEnabled
            ? [
                "'self'",
                "'unsafe-inline'",
                'https://pagead2.googlesyndication.com',
                'https://partner.googleadservices.com',
                'https://tpc.googlesyndication.com',
                'https://adtrafficquality.google',
              ]
            : ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
          connectSrc: adsEnabled
            ? [
                "'self'",
                'https://pagead2.googlesyndication.com',
                'https://adtrafficquality.google',
                'https://googleads.g.doubleclick.net',
              ]
            : ["'self'"],
          frameSrc: adsEnabled
            ? [
                "'self'",
                'https://googleads.g.doubleclick.net',
                'https://tpc.googlesyndication.com',
                'https://www.google.com',
              ]
            : ["'none'"],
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
      exposedHeaders: ['X-Operation-Token'],
      origin: config.isProduction
        ? config.clientOrigin.split(',').map((origin) => origin.trim())
        : true,
    }),
  );
  app.use(compression());
  app.use(express.json({ limit: '32kb' }));

  // SEO & Monetization endpoints (robots.txt, sitemap.xml, ads.txt, security.txt)
  app.get('/.well-known/security.txt', (_req, res) => {
    const expires = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    res
      .type('text/plain')
      .send(
        `Contact: https://github.com/Lonewolf7779/PDFly/security/advisories\nExpires: ${expires}\nPreferred-Languages: en\nCanonical: ${config.siteUrl}/.well-known/security.txt\n`,
      );
  });

  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send(
      `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${config.siteUrl}/sitemap.xml\n`,
    );
  });

  app.get('/sitemap.xml', (_req, res) => {
    const today = new Date().toISOString().slice(0, 10);
    const urls = ['', ...SEO_TOOL_SLUGS.map((slug) => `/${slug}`)];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (u) => `  <url>
    <loc>${config.siteUrl}${u || '/'}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>${u === '' ? '1.0' : u.includes('pdf') || u.includes('pages') ? '0.9' : '0.5'}</priority>
  </url>`,
  )
  .join('\n')}
</urlset>`;
    res.type('application/xml').send(xml);
  });

  app.get('/ads.txt', (_req, res) => {
    if (!config.adsensePublisherId) {
      res.status(404).type('text/plain').send('# Set ADSENSE_PUBLISHER_ID to enable ads.txt\n');
      return;
    }
    const pubId = config.adsensePublisherId.replace(/^ca-/i, '');
    res.type('text/plain').send(`google.com, ${pubId}, DIRECT, f08c47fec0942fa0\n`);
  });

  let inflightUploadBytes = 0;

  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    // CSRF guard for state-mutating requests carrying cookie sessions in production
    if (
      config.isProduction &&
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      (req.header('cookie') ?? '').includes('pdfly_session=')
    ) {
      const secFetchSite = req.header('sec-fetch-site');
      const origin = req.header('origin');
      const allowedOrigins = config.clientOrigin.split(',').map((o) => o.trim());
      if (
        (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'same-site') ||
        (origin && !allowedOrigins.includes(origin))
      ) {
        res.status(403).json({ error: 'Cross-site request blocked.', code: 'CSRF_BLOCKED' });
        return;
      }
    }
    const raw = req.headers['content-length'];
    if (raw) {
      const length = Number(raw);
      if (Number.isFinite(length) && length > 0) {
        recordUploadBytes(length);
        if (length > config.maxTotalUploadBytes) {
          res.status(413).json({
            error: `Total upload must be smaller than ${Math.round(config.maxTotalUploadBytes / (1024 * 1024))} MB.`,
            code: 'PAYLOAD_TOO_LARGE',
          });
          return;
        }
        if (inflightUploadBytes + length > config.maxInflightUploadBytes) {
          res.setHeader('Retry-After', '5');
          res.status(503).json({
            error: 'Server is busy processing large uploads. Please retry in a few seconds.',
            code: 'UPLOAD_BACKPRESSURE',
          });
          return;
        }
        inflightUploadBytes += length;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          inflightUploadBytes = Math.max(0, inflightUploadBytes - length);
        };
        res.on('finish', release);
        res.on('close', release);
      }
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'pdfly', uptime: Math.round(process.uptime()) });
  });

  app.get('/api/config/public', (_req, res) => {
    res.json({
      adsensePublisherId: config.adsensePublisherId,
      siteUrl: config.siteUrl,
    });
  });

  app.post('/api/feedback', (req, res) => {
    const tool = typeof req.body?.tool === 'string' ? req.body.tool.slice(0, 40) : '';
    const rating = req.body?.rating;
    if (!/^[a-z0-9-]+$/.test(tool) || (rating !== 'up' && rating !== 'down')) {
      res.status(400).json({ error: 'Invalid feedback payload.' });
      return;
    }
    recordFeedback(tool, rating);
    res.status(204).end();
  });

  app.get(
    '/api/ready',
    asyncHandler(async (_req, res) => {
      const memory = process.memoryUsage();
      const jobs = documentExecutionService.stats();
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

      const stats = documentExecutionService.stats();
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

  const pdfjsRootDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  app.use(
    '/pdfjs/cmaps',
    express.static(path.join(pdfjsRootDir, 'cmaps'), {
      index: false,
      maxAge: '1y',
      immutable: true,
    }),
  );
  app.use(
    '/pdfjs/standard_fonts',
    express.static(path.join(pdfjsRootDir, 'standard_fonts'), {
      index: false,
      maxAge: '1y',
      immutable: true,
    }),
  );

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
      route: metricRoute(req),
      stage: 'http',
      errorCode: 'INTERNAL_ERROR',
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
