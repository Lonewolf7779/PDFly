import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { config } from '../config';
import { AppError } from '../errors';
import { hashPassword, verifyPassword } from './password';
import { accountStore } from './store';
import type { User } from './types';

export type PublicUser = Pick<User, 'id' | 'email' | 'plan' | 'createdAt'>;

export function publicUser(user: User): PublicUser {
  return {
    id: user.id,
    email: user.email,
    plan: user.plan,
    createdAt: user.createdAt,
  };
}

function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') throw new AppError('Email is required.', 400, 'INVALID_EMAIL');
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AppError('Enter a valid email address.', 400, 'INVALID_EMAIL');
  }
  return email;
}

function validatePassword(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length < 10 || raw.length > 128) {
    throw new AppError('Password must be 10–128 characters.', 400, 'INVALID_PASSWORD');
  }
  return raw;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

async function createSession(user: User): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  await accountStore.createSession({
    tokenHash: hashToken(token),
    userId: user.id,
    createdAt: now,
    expiresAt: now + config.sessionTtlMs,
  });
  return token;
}

export async function register(rawEmail: unknown, rawPassword: unknown): Promise<{
  user: PublicUser;
  token: string;
}> {
  const email = normalizeEmail(rawEmail);
  const password = validatePassword(rawPassword);
  const passwordHash = await hashPassword(password);
  let user: User;
  try {
    user = await accountStore.createUser({
      id: randomUUID(),
      email,
      passwordHash,
      plan: 'free',
      createdAt: Date.now(),
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'EMAIL_TAKEN') {
      throw new AppError('An account with this email already exists.', 409, 'EMAIL_TAKEN');
    }
    throw error;
  }
  const token = await createSession(user);
  return { user: publicUser(user), token };
}

export async function login(rawEmail: unknown, rawPassword: unknown): Promise<{
  user: PublicUser;
  token: string;
}> {
  const email = normalizeEmail(rawEmail);
  const password = validatePassword(rawPassword);
  const user = await accountStore.getUserByEmail(email);
  if (!user || !(await verifyPassword(password, user.passwordHash))) {
    throw new AppError('Email or password is incorrect.', 401, 'INVALID_CREDENTIALS');
  }
  const token = await createSession(user);
  return { user: publicUser(user), token };
}

export async function authenticateToken(token: string | undefined): Promise<User | null> {
  if (!token) return null;
  const session = await accountStore.getSession(hashToken(token));
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    await accountStore.deleteSession(session.tokenHash).catch(() => undefined);
    return null;
  }
  return accountStore.getUserById(session.userId);
}

export async function logout(token: string | undefined): Promise<void> {
  if (!token) return;
  await accountStore.deleteSession(hashToken(token));
}

export function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() || undefined;
}

export function cookieToken(cookieHeader: string | undefined, name = 'pdfly_session'): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [rawKey, ...rest] = part.trim().split('=');
    if (rawKey === name && rest.length > 0) {
      try {
        return decodeURIComponent(rest.join('=').trim()) || undefined;
      } catch {
        return rest.join('=').trim() || undefined;
      }
    }
  }
  return undefined;
}

export function extractSessionToken(
  authHeader: string | undefined,
  cookieHeader: string | undefined,
): string | undefined {
  return bearerToken(authHeader) ?? cookieToken(cookieHeader);
}

export function subjectKeyFor(user: User | null, ip?: string): string {
  if (user) return `user:${user.id}`;
  const digest = createHash('sha256').update(ip ?? 'unknown').digest('hex');
  return `ip:${digest.slice(0, 32)}`;
}

export function currentPeriod(): string {
  return new Date().toISOString().slice(0, 7);
}

export type QuotaReservation = {
  id: string;
  subjectKey: string;
  period: string;
  jobs: number;
  bytes: number;
  settled: boolean;
};

const settledReservations = new Set<string>();

function rememberSettled(id: string): boolean {
  if (settledReservations.has(id)) return false;
  if (settledReservations.size >= 10_000) {
    const oldest = settledReservations.values().next().value;
    if (oldest) settledReservations.delete(oldest);
  }
  settledReservations.add(id);
  return true;
}

export async function checkQuota(subjectKey: string): Promise<void> {
  const usage = await accountStore.getUsage(subjectKey, currentPeriod());
  if (!usage) return;
  if (usage.jobs >= config.freeMonthlyJobQuota || usage.bytes >= config.freeMonthlyBytesQuota) {
    throw new AppError(
      'Monthly usage limit reached. Please try again next month.',
      429,
      'QUOTA_EXCEEDED',
    );
  }
}

export async function reserveQuota(
  subjectKey: string,
  bytes: number,
  limits?: { maxJobs?: number; maxBytes?: number },
): Promise<QuotaReservation> {
  const period = currentPeriod();
  const safeBytes = Math.max(0, Math.floor(Number.isFinite(bytes) ? bytes : 0));
  const maxJobs = limits?.maxJobs ?? config.freeMonthlyJobQuota;
  const maxBytes = limits?.maxBytes ?? config.freeMonthlyBytesQuota;

  const { reserved } = await accountStore.reserveUsage(
    subjectKey,
    period,
    1,
    safeBytes,
    maxJobs,
    maxBytes,
  );
  if (!reserved) {
    throw new AppError(
      'Monthly usage limit reached. Please try again next month.',
      429,
      'QUOTA_EXCEEDED',
    );
  }
  return {
    id: randomUUID(),
    subjectKey,
    period,
    jobs: 1,
    bytes: safeBytes,
    settled: false,
  };
}

export function commitQuota(reservation: QuotaReservation | undefined): void {
  if (!reservation) return;
  reservation.settled = true;
  rememberSettled(reservation.id);
}

export async function releaseQuota(reservation: QuotaReservation | undefined): Promise<void> {
  if (!reservation || reservation.settled) return;
  if (!rememberSettled(reservation.id)) {
    reservation.settled = true;
    return;
  }
  reservation.settled = true;
  await accountStore.releaseUsage(
    reservation.subjectKey,
    reservation.period,
    reservation.jobs,
    reservation.bytes,
  );
}

export async function getSubjectUsage(subjectKey: string) {
  return accountStore.getUsage(subjectKey, currentPeriod());
}

export async function recordUsage(subjectKey: string, bytes: number): Promise<void> {
  await accountStore.addUsage(subjectKey, currentPeriod(), 1, bytes);
}

type IdempotencyEntry<T> = {
  fingerprint: string;
  expiresAt: number;
  promise: Promise<T>;
};

const memoryFingerprintKey = randomBytes(32);
const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
const idempotencyCache = new Map<string, IdempotencyEntry<unknown>>();

function sweepIdempotency(): void {
  const now = Date.now();
  for (const [k, v] of idempotencyCache.entries()) {
    if (v.expiresAt <= now) idempotencyCache.delete(k);
  }

}

export function parseIdempotencyKey(rawHeader: string | undefined): string | undefined {
  if (!rawHeader) return undefined;
  const trimmed = rawHeader.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 128 || !/^[\x21-\x7E]+$/.test(trimmed)) {
    throw new AppError(
      'Idempotency-Key must be 1–128 printable ASCII characters.',
      400,
      'INVALID_IDEMPOTENCY_KEY',
    );
  }
  return trimmed;
}

export function computeRequestFingerprint(
  operation: string,
  files: Array<{ buffer: Buffer; size?: number }>,
  options: unknown,
): string {
  const key = config.databaseUrl ? Buffer.from(process.env.OPERATION_REPLAY_KEY ?? '', 'hex') : memoryFingerprintKey;
  const hash = createHmac('sha256', key);
  const descriptors = files.map(file => ({
    name: (file as {originalname?:string}).originalname ?? '',
    length: file.buffer.length,
    digest: createHash('sha256').update(file.buffer).digest('hex'),
  }));
  const canonical = JSON.stringify({operation,descriptors,options}, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  hash.update(canonical);
  return hash.digest('hex');
}

export async function executeWithIdempotency<T>(params: {
  subjectKey: string;
  scope: string;
  idempotencyKey?: string;
  fingerprint: string;
  onReplay?: (result:T)=>void;
  run: () => Promise<T>;
}): Promise<T> {
  if (!params.idempotencyKey) {
    return params.run();
  }
  sweepIdempotency();
  const compositeKey = `${params.subjectKey}:${params.scope}:${params.idempotencyKey}`;
  const existing = idempotencyCache.get(compositeKey) as IdempotencyEntry<T> | undefined;
  if (existing && existing.expiresAt > Date.now()) {
    if (existing.fingerprint !== params.fingerprint) {
      throw new AppError(
        'Idempotency-Key has already been used with a different request payload.',
        409,
        'IDEMPOTENCY_CONFLICT',
      );
    }
    const result = await existing.promise;
    params.onReplay?.(result);
    return result;
  }

  if (idempotencyCache.size >= 5000) throw new AppError('Replay capacity reached.',503,'REPLAY_CAPACITY');
  const promise = params.run().catch((err) => {
    idempotencyCache.delete(compositeKey);
    throw err;
  });
  idempotencyCache.set(compositeKey, {
    fingerprint: params.fingerprint,
    expiresAt: Infinity,
    promise,
  });
  const result=await promise;
  const entry=idempotencyCache.get(compositeKey);
  if(entry) entry.expiresAt=Date.now()+IDEMPOTENCY_TTL_MS;
  return result;
}

export async function checkAccountsHealth(): Promise<boolean> {
  return accountStore.healthCheck();
}

export async function initAccounts(): Promise<void> {
  await accountStore.init();
}

export async function closeAccounts(): Promise<void> {
  await accountStore.close();
}
