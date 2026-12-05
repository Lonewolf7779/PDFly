import { randomUUID } from 'node:crypto';
import { durable } from '../operations/ledger';
import { loadReplay, runDurableSync, saveReplay } from '../operations/sync';
import type { Request, RequestHandler, Response } from 'express';
import {
  authenticateToken,
  checkQuota,
  commitQuota,
  computeRequestFingerprint,
  executeWithIdempotency,
  extractSessionToken,
  parseIdempotencyKey,
  releaseQuota,
  reserveQuota,
  subjectKeyFor,
} from '../accounts/service';
import type { User } from '../accounts/types';
import { config } from '../config';
import { AppError } from '../errors';
import { scanUploads } from '../security/scan';

export type RequestAuthContext = {
  user: User | null;
  subjectKey: string;
};

const FORGED_IDENTITY_KEYS = [
  'userId',
  'user_id',
  'ownerId',
  'ownerUserId',
  'subjectKey',
  'subject_key',
  'tenantId',
  'tenant_id',
  'plan',
  'quota',
] as const;

/**
 * Strips any client-supplied identity/plan fields from req.body so downstream handlers
 * can never confuse untrusted request fields with server-verified authentication context.
 */
export function stripClientIdentityFields(target: unknown): void {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return;
  const record = target as Record<string, unknown>;
  for (const key of FORGED_IDENTITY_KEYS) {
    if (key in record) {
      delete record[key];
    }
  }
}

export async function resolveRequestAuth(req: Request, res: Response): Promise<RequestAuthContext> {
  const cached = res.locals.pdflyAuth as RequestAuthContext | undefined;
  if (cached) return cached;

  stripClientIdentityFields(req.body);
  const token = extractSessionToken(req.header('authorization'), req.header('cookie'));
  const user = await authenticateToken(token);
  const subjectKey = subjectKeyFor(user, req.ip);
  const ctx: RequestAuthContext = { user, subjectKey };
  res.locals.pdflyAuth = ctx;
  return ctx;
}

/**
 * Pre-upload gate applied BEFORE multipart parsing on all processing routes (/api/jobs, /api/*, /api/edit/*).
 * Enforces REQUIRE_AUTH_FOR_JOBS and fast-rejects already-exhausted quotas before buffering uploads.
 */
export const requireProcessingAccess: RequestHandler = (req, res, next) => {
  void (async () => {
    const { user, subjectKey } = await resolveRequestAuth(req, res);
    if (!user && config.requireAuthForJobs) {
      throw new AppError('Sign in to process documents.', 401, 'AUTH_REQUIRED');
    }
    if (!parseIdempotencyKey(req.header('idempotency-key') ?? req.header('x-idempotency-key'))) {
      await checkQuota(subjectKey);
    }
    next();
  })().catch(next);
};

/**
 * Unified authorization, malware scan, idempotency deduplication, cancellation wiring,
 * and atomic quota reservation wrapper for synchronous and editor processing endpoints.
 */
export async function executeAuthorizedProcessing<T>(
  req: Request,
  res: Response,
  params: {
    operation: string;
    files: Array<{ buffer: Buffer; originalname?: string; size?: number }>;
    options?: unknown;
    run: (signal: AbortSignal, ctx: RequestAuthContext) => Promise<T>;
  },
): Promise<T> {
  stripClientIdentityFields(req.body);
  const ctx = await resolveRequestAuth(req, res);
  if (!ctx.user && config.requireAuthForJobs) {
    throw new AppError('Sign in to process documents.', 401, 'AUTH_REQUIRED');
  }

  const idempotencyKey = parseIdempotencyKey(
    req.header('idempotency-key') ?? req.header('x-idempotency-key'),
  );
  const fingerprint = computeRequestFingerprint(params.operation, params.files, params.options);
  const totalBytes = params.files.reduce(
    (sum, f) => sum + (typeof f.size === 'number' ? f.size : f.buffer.length),
    0,
  );

  const controller = new AbortController();
  const abort = () => { if (!res.writableEnded) controller.abort(); };
  req.on('aborted', abort);
  res.on('close', abort);
  if (req.aborted || res.destroyed) abort();
  try {
    await scanUploads(params.files);
    const run = () => params.run(controller.signal, ctx);
    if (durable) return await runDurableSync({
      subject: ctx.subjectKey, scope: 'sync:' + params.operation, key: idempotencyKey, fingerprint, bytes: totalBytes,
      replayProof: req.header('x-operation-token'), setToken: t => res.setHeader('X-Operation-Token', t), run,
    });
    const charged = async <R>(fn: () => Promise<R>) => {
      const reservation = await reserveQuota(ctx.subjectKey, totalBytes);
      try {
        const result = await fn();
        commitQuota(reservation);
        return result;
      } catch (error) { await releaseQuota(reservation); throw error; }
    };
    if (!idempotencyKey) return await charged(run);
    let original: { result: T } | undefined;
    const cached = await executeWithIdempotency<{ key?: string; token: string }>({
      subjectKey: ctx.subjectKey, scope: 'sync:' + params.operation, idempotencyKey, fingerprint,
      run: () => charged(async () => {
        const result = await run();
        const key = await saveReplay(randomUUID(), result);
        original = { result };
        return { key, token: randomUUID() };
      }),
      onReplay: entry => {
        if (!ctx.user && req.header('x-operation-token') !== entry.token)
          throw new AppError('Anonymous replay requires the original operation token.', 403, 'REPLAY_AUTH_REQUIRED');
      },
    });
    res.setHeader('X-Operation-Token', cached.token);
    return original ? original.result : await loadReplay<T>(cached.key);
  } finally {
    req.off('aborted', abort);
    res.off('close', abort);
  }
}
