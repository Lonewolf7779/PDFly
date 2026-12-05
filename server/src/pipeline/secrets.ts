import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type IORedis from 'ioredis';
import { config } from '../config';
import { AppError } from '../errors';
import { createRedisConnection } from './redis';

export type JobSecrets = {
  password?: string;
  ownerPassword?: string;
};

type MemorySecretRecord = {
  secrets: JobSecrets;
  tool: string;
  expiresAt: number;
};

type EncryptedEnvelope = {
  v: 1;
  iv: string;
  tag: string;
  ct: string;
};

const MAX_SECRET_TTL_MS = 5 * 60 * 1000; // Strictly capped 5-minute TTL for transient secrets
const memorySecrets = new Map<string, MemorySecretRecord>();
let secretRedisClient: IORedis | null = null;

function getSecretRedis(): IORedis {
  if (!secretRedisClient) {
    secretRedisClient = createRedisConnection();
  }
  return secretRedisClient;
}

function redisSecretKey(jobId: string): string {
  return `pdfly:job-secret:${jobId}`;
}

function parseMasterSecretKey(rawKey: string): Buffer | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  try {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === 32) return decoded;
  } catch {
    /* invalid base64 */
  }
  return null;
}

function buildAad(jobId: string, tool: string): Buffer {
  return Buffer.from(`pdfly-job-secret:v1:${jobId}:${tool}`, 'utf8');
}

export function encryptSecretEnvelope(
  jobId: string,
  tool: string,
  secrets: JobSecrets,
  key: Buffer,
): EncryptedEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(buildAad(jobId, tool));
  const plainBuf = Buffer.from(JSON.stringify(secrets), 'utf8');
  try {
    const ct = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      iv: iv.toString('base64url'),
      tag: tag.toString('base64url'),
      ct: ct.toString('base64url'),
    };
  } finally {
    plainBuf.fill(0);
  }
}

export function decryptSecretEnvelope(
  jobId: string,
  tool: string,
  envelope: EncryptedEnvelope,
  key: Buffer,
): JobSecrets {
  if (!envelope || envelope.v !== 1) {
    throw new AppError('Invalid job secret envelope version.', 422, 'INVALID_JOB_SECRET');
  }
  const iv = Buffer.from(envelope.iv, 'base64url');
  const tag = Buffer.from(envelope.tag, 'base64url');
  const ct = Buffer.from(envelope.ct, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new AppError('Malformed job secret parameters.', 422, 'INVALID_JOB_SECRET');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(buildAad(jobId, tool));
  decipher.setAuthTag(tag);
  const plainBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
  try {
    const parsed = JSON.parse(plainBuf.toString('utf8')) as JobSecrets;
    return {
      ...(typeof parsed.password === 'string' ? { password: parsed.password } : {}),
      ...(typeof parsed.ownerPassword === 'string' ? { ownerPassword: parsed.ownerPassword } : {}),
    };
  } finally {
    plainBuf.fill(0);
  }
}

function sweepExpiredMemorySecrets(): void {
  const now = Date.now();
  for (const [id, entry] of memorySecrets.entries()) {
    if (entry.expiresAt <= now) memorySecrets.delete(id);
  }
}

export function stripSensitiveJobOptions(options: unknown): Record<string, unknown> {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return {};
  const clone: Record<string, unknown> = { ...(options as Record<string, unknown>) };
  delete clone.password;
  delete clone.ownerPassword;
  return clone;
}

export function extractJobSecrets(options: unknown): {
  scrubbedOptions: Record<string, unknown>;
  secrets?: JobSecrets;
} {
  const scrubbedOptions = stripSensitiveJobOptions(options);
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return { scrubbedOptions };
  }
  const raw = options as Record<string, unknown>;
  const password = typeof raw.password === 'string' && raw.password.length > 0 ? raw.password : undefined;
  const ownerPassword =
    typeof raw.ownerPassword === 'string' && raw.ownerPassword.length > 0
      ? raw.ownerPassword
      : undefined;
  if (password === undefined && ownerPassword === undefined) {
    return { scrubbedOptions };
  }
  return {
    scrubbedOptions,
    secrets: {
      ...(password !== undefined ? { password } : {}),
      ...(ownerPassword !== undefined ? { ownerPassword } : {}),
    },
  };
}

/**
 * Stores transient PDF passwords WITHOUT ever writing plaintext to JobRecord or Redis.
 * - Inline worker mode: process-local Map with <= 5-minute TTL and single-read consumption.
 * - External Redis worker mode: AES-256-GCM authenticated ciphertext (bound via AAD to jobId + tool)
 *   under a dedicated short-lived Redis key if JOB_SECRET_KEY (32 bytes) is configured;
 *   otherwise FAILS CLOSED with 503 EXTERNAL_SECRET_DELIVERY_UNCONFIGURED.
 */
export async function stageJobSecrets(
  jobId: string,
  tool: string,
  secrets: JobSecrets | undefined,
  jobTtlMs: number,
): Promise<void> {
  sweepExpiredMemorySecrets();
  if (!secrets) return;

  const ttlMs = Math.max(5_000, Math.min(jobTtlMs, MAX_SECRET_TTL_MS));
  if (config.workerInline && !(config.databaseUrl && config.queueDriver === 'redis')) {
    memorySecrets.set(jobId, {
      secrets: { ...secrets },
      tool,
      expiresAt: Date.now() + ttlMs,
    });
    return;
  }

  const key = parseMasterSecretKey(config.jobSecretKey);
  if (!key) {
    throw new AppError(
      'Password-bearing async jobs are disabled in external-worker mode unless a 32-byte JOB_SECRET_KEY is configured, preventing plaintext PDF passwords from persisting in Redis.',
      503,
      'EXTERNAL_SECRET_DELIVERY_UNCONFIGURED',
    );
  }

  const envelope = encryptSecretEnvelope(jobId, tool, secrets, key);
  const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
  await getSecretRedis().set(redisSecretKey(jobId), JSON.stringify(envelope), 'EX', ttlSeconds);
}

/**
 * Atomically consumes and deletes staged job secrets at most once.
 */
export async function consumeStagedJobSecrets(
  jobId: string,
  tool: string,
): Promise<JobSecrets | undefined> {
  sweepExpiredMemorySecrets();
  const mem = memorySecrets.get(jobId);
  if (mem) {
    memorySecrets.delete(jobId);
    if (mem.expiresAt <= Date.now() || mem.tool !== tool) {
      return undefined;
    }
    return mem.secrets;
  }

  if (config.queueDriver !== 'redis' || (config.workerInline && !config.databaseUrl)) {
    return undefined;
  }

  const key = parseMasterSecretKey(config.jobSecretKey);
  if (!key) return undefined;

  const rKey = redisSecretKey(jobId);
  const redis = getSecretRedis();
  // Atomic single-use fetch-and-delete via Lua so concurrent consumers can never read twice
  const raw = (await redis.eval(
    `local val = redis.call('GET', KEYS[1]); if val then redis.call('DEL', KEYS[1]); end; return val;`,
    1,
    rKey,
  )) as string | null;
  if (!raw) return undefined;

  try {
    const envelope = JSON.parse(raw) as EncryptedEnvelope;
    return decryptSecretEnvelope(jobId, tool, envelope, key);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('Could not authenticate staged job secret.', 422, 'INVALID_JOB_SECRET');
  }
}

export async function purgeJobSecrets(jobId: string): Promise<void> {
  memorySecrets.delete(jobId);
  if (config.queueDriver === 'redis' && (!config.workerInline || config.databaseUrl)) {
    await getSecretRedis().del(redisSecretKey(jobId)).catch(() => undefined);
  }
}

export async function closeSecretStore(): Promise<void> {
  memorySecrets.clear();
  if (secretRedisClient) {
    const client = secretRedisClient;
    secretRedisClient = null;
    await client.quit().catch(() => client.disconnect());
  }
}
