import os from 'node:os';
import path from 'node:path';

function numericEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return fallback;
}

function trustProxyEnv(): boolean | number | string {
  const raw = process.env.TRUST_PROXY?.trim();
  if (!raw) return process.env.NODE_ENV === 'production' ? 1 : false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : raw;
}

const isProduction = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);

// Smart $0 Cloud Mode: only default to Redis when REDIS_URL is actually configured,
// allowing single-container free-tier deployments (Render Free, HuggingFace, Koyeb, Railway)
// to run with inline worker + local disk at $0 cost until Redis/S3 are added!
const defaultQueue = process.env.REDIS_URL ? 'redis' : 'memory';
const queueDriver = (process.env.QUEUE_DRIVER ?? defaultQueue) === 'redis' ? 'redis' : 'memory';
const storageDriver = (process.env.STORAGE_DRIVER ?? 'local') === 's3' ? 's3' : 'local';

export const config = {
  port: numericEnv('PORT', 3001),
  host: process.env.HOST ?? '0.0.0.0',
  isProduction,
  isTest,
  siteUrl: (process.env.SITE_URL ?? 'https://pdfly.app').replace(/\/+$/, ''),
  adsensePublisherId: (process.env.ADSENSE_PUBLISHER_ID ?? '').trim(),
  clientOrigin: process.env.CLIENT_ORIGIN ?? 'http://localhost:5173',
  trustProxy: trustProxyEnv(),
  maxFileSizeBytes: numericEnv('MAX_FILE_SIZE_MB', 25) * 1024 * 1024,
  maxFiles: numericEnv('MAX_FILES', 15),
  maxTotalUploadBytes: numericEnv('MAX_TOTAL_UPLOAD_MB', 75) * 1024 * 1024,
  maxInflightUploadBytes: numericEnv('MAX_INFLIGHT_UPLOAD_MB', 180) * 1024 * 1024,
  jobTimeoutMs: numericEnv('JOB_TIMEOUT_MS', 90_000),
  rateLimitWindowMs: numericEnv('RATE_LIMIT_WINDOW_MIN', 15) * 60 * 1000,
  rateLimitMax: numericEnv('RATE_LIMIT_MAX', 60),
  jobCreateRateLimitMax: numericEnv('JOB_CREATE_RATE_LIMIT_MAX', 45),
  jobStatusRateLimitMax: numericEnv('JOB_STATUS_RATE_LIMIT_MAX', 600),
  maxConcurrentJobs: numericEnv('MAX_CONCURRENT_JOBS', 2),
  maxQueuedJobs: numericEnv('MAX_QUEUED_JOBS', 20),
  requestTimeoutMs: numericEnv('REQUEST_TIMEOUT_MS', 120_000),
  headersTimeoutMs: numericEnv('HEADERS_TIMEOUT_MS', 65_000),
  keepAliveTimeoutMs: numericEnv('KEEP_ALIVE_TIMEOUT_MS', 62_000),
  shutdownTimeoutMs: numericEnv('SHUTDOWN_TIMEOUT_MS', 15_000),
  metricsEnabled: boolEnv('METRICS_ENABLED', true),
  metricsToken: process.env.METRICS_TOKEN ?? '',
  clientDist: path.resolve(__dirname, '..', '..', 'client', 'dist'),

  queueDriver,
  workerInline: boolEnv('WORKER_INLINE', queueDriver === 'memory'),
  workerConcurrency: numericEnv('WORKER_CONCURRENCY', 2),
  workerSandboxDir: path.resolve(
    process.env.WORKER_SANDBOX_DIR ?? path.join(os.tmpdir(), 'pdfly-worker-sandbox'),
  ),
  workerMaxMemoryMb: numericEnv('WORKER_MAX_MEMORY_MB', 1024),
  workerMaxTasksPerChild: numericEnv('WORKER_MAX_TASKS_PER_CHILD', 50),
  jobSecretKey: (process.env.JOB_SECRET_KEY ?? '').trim(),
  redisUrl: process.env.REDIS_URL ?? '',
  requireDurableInfra: boolEnv('REQUIRE_DURABLE_INFRA', false),

  storageDriver,
  storageDir: path.resolve(process.env.STORAGE_DIR ?? path.join(process.cwd(), '.data', 'storage')),
  s3Bucket: process.env.S3_BUCKET ?? '',
  s3Region: process.env.S3_REGION ?? 'auto',
  s3Endpoint: process.env.S3_ENDPOINT ?? '',
  s3AccessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
  s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
  s3ForcePathStyle: boolEnv('S3_FORCE_PATH_STYLE', false),
  downloadUrlTtlSeconds: numericEnv('DOWNLOAD_URL_TTL_MIN', 10) * 60,

  jobTtlSeconds: numericEnv('JOB_TTL_MIN', 60) * 60,
  cleanupIntervalMs: numericEnv('CLEANUP_INTERVAL_MIN', 10) * 60 * 1000,

  databaseUrl: process.env.DATABASE_URL ?? '',
  sessionTtlMs: numericEnv('AUTH_SESSION_TTL_HOURS', 24 * 7) * 60 * 60 * 1000,
  freeMonthlyJobQuota: numericEnv('FREE_MONTHLY_JOB_QUOTA', 250),
  freeMonthlyBytesQuota: numericEnv('FREE_MONTHLY_BYTES_QUOTA_MB', 2000) * 1024 * 1024,
  requireAuthForJobs: boolEnv('REQUIRE_AUTH_FOR_JOBS', false),
  enableLegacyEditRender: boolEnv('LEGACY_EDIT_RENDER_ENABLED', !isProduction),

  clamavHost: process.env.CLAMAV_HOST ?? '',
  clamavPort: numericEnv('CLAMAV_PORT', 3310),
  clamavRequired: boolEnv('CLAMAV_REQUIRED', false),
  clamavTimeoutMs: numericEnv('CLAMAV_TIMEOUT_MS', 30_000),
};
