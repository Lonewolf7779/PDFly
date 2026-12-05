import { AppError } from './errors';

type Level = 'info' | 'warn' | 'error';

type Fields = Record<string, unknown>;

export type LogEntry = {
  time: string;
  level: Level;
  service: 'pdfly';
  message: string;
  [key: string]: unknown;
};

const silent =
  process.env.NODE_ENV === 'test' ||
  Boolean(process.env.VITEST);

const SENSITIVE_KEY_RE =
  /(password|ownerpassword|passphrase|secret|token|ownertoken|sessiontoken|authorization|authheader|cookie|set-cookie|x-job-token|x-metrics-token|credential|apikey|api_key|api-key|privatekey|filename|originalname|filepath|filebuffer|rawbody|documenttext)/i;

const ALLOWLISTED_DIAGNOSTIC_KEYS = new Set([
  'requestId',
  'jobId',
  'executionId',
  'tool',
  'job',
  'stage',
  'status',
  'errorCode',
  'code',
  'method',
  'route',
  'path',
  'durationMs',
  'ipcConnected',
  'waitMs',
  'bytes',
  'outputBytes',
  'inputs',
  'outputs',
  'cutoff',
  'signal',
  'timeoutMs',
  'queueDriver',
  'storageDriver',
  'concurrency',
  'environment',
  'worker',
  'queue',
  'storage',
  'accounts',
  'url',
  'pid',
  'exitCode',
  'attempt',
  'reason',
  'subjectKey',
  'subjectType',
  'response',
  'signature',
  'error',
  'cause',
  'name',
  'message',
  'stackFrames',
]);

let testObserver: ((entry: LogEntry, serialized: string) => void) | null = null;

export function setLogObserverForTests(
  observer: ((entry: LogEntry, serialized: string) => void) | null,
): void {
  testObserver = observer;
}

/**
 * Scrubs untrusted strings so credentials (quoted or unquoted), bearer/session/job tokens,
 * filenames (including Unicode and spaces), filesystem paths, and emails never leak into logs.
 */
export function sanitizeLogText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/Basic\s+[A-Za-z0-9._~+/=-]+/gi, 'Basic [REDACTED]')
    .replace(/pdfly_session=[^;\s"'&]+/gi, 'pdfly_session=[REDACTED]')
    .replace(
      /\b(?:ownerPassword|userPassword|password|passphrase|secret|ownerToken|sessionToken|x-job-token|x-metrics-token|job[_-]?token|authorization|cookie|api[_-]?key|token)\s*(?:[:=]|\bis\b)\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\])"']+)/gi,
      '[CREDENTIAL_REDACTED]',
    )
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]')
    .replace(
      /(?:[A-Za-z]:[\\/]|\/(?:tmp|var|app|home|Users|etc|opt|mnt|proc|srv|root|data|\.data)[\\/])[^\r\n"'<>|:*?]+/g,
      '[PATH]',
    )
    .replace(
      /[\p{L}\p{M}\p{N}._-](?:[\p{L}\p{M}\p{N}._\- ()[\]]{0,120}[\p{L}\p{M}\p{N}._-])?\.(?:pdf|docx?|xlsx?|pptx?|jpe?g|png|webp|zip|html?|csv|txt|md)\b/giu,
      '[FILENAME]',
    )
    .replace(/subjectKey=[^\s,;]+/gi, 'subjectKey=[SUBJECT]')
    .replace(/"[^"\r\n]{1,240}"/g, '"[REDACTED]"')
    .replace(/'[^'\r\n]{2,240}'/g, "'[REDACTED]'")
    .replace(/`[^`\r\n]{1,240}`/g, '`[REDACTED]`')
    .slice(0, 240);
}

export function serializeError(error: unknown, depth = 0): Fields {
  if (depth >= 4) return { code: 'CAUSE_DEPTH_LIMIT' };
  if (!(error instanceof Error)) return { code: 'UNKNOWN_ERROR' };

  // Parser messages, stacks and thrown values can contain arbitrary document bytes.
  const fields: Fields = error instanceof AppError
    ? { code: error.code, status: error.status }
    : { code: 'INTERNAL_ERROR' };
  if (error.cause !== undefined) fields.cause = serializeError(error.cause, depth + 1);
  return fields;
}

export function sanitizeLogFields(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Error) return serializeError(value, depth);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `[BINARY:${value.byteLength}]`;
  if (typeof value === 'string') return sanitizeLogText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 5) return '[TRUNCATED]';

  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogFields(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else if (k === 'subjectKey' && typeof v === 'string') {
        // Hash/prefix only so user IDs or IP hashes are not exposed in full
        out[k] = v.startsWith('user:') ? 'user:[REDACTED]' : v.slice(0, 11);
      } else if (!ALLOWLISTED_DIAGNOSTIC_KEYS.has(k)) {
        out[k] = '[FILTERED_FIELD]';
      } else {
        out[k] = sanitizeLogFields(v, depth + 1);
      }
    }
    return out;
  }

  return '[UNSERIALIZABLE]';
}

function emit(level: Level, message: string, fields: Fields = {}): void {
  const sanitized = sanitizeLogFields(fields) as Fields;
  const record: LogEntry = {
    time: new Date().toISOString(),
    level,
    service: 'pdfly',
    message: sanitizeLogText(message),
    ...sanitized,
  };
  const line = JSON.stringify(record);
  testObserver?.(record, line);
  if (silent) return;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export const logger = {
  info(message: string, fields?: Fields): void {
    emit('info', message, fields);
  },
  warn(message: string, fields?: Fields): void {
    emit('warn', message, fields);
  },
  error(message: string, fields?: Fields): void {
    emit('error', message, fields);
  },
};
