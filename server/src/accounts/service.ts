import { createHash, randomBytes, randomUUID } from 'node:crypto';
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

export async function recordUsage(subjectKey: string, bytes: number): Promise<void> {
  await accountStore.addUsage(subjectKey, currentPeriod(), 1, bytes);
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
