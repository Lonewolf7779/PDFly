import net from 'node:net';
import { config } from '../config';
import { AppError } from '../errors';
import { logger, serializeError } from '../logger';
import { recordScan } from '../metrics';

export interface ScanOptions {
  host: string;
  port: number;
  timeoutMs: number;
}

export interface ScanHealth {
  enabled: boolean;
  required: boolean;
  healthy: boolean;
}

const CHUNK_SIZE = 64 * 1024;

function defaultOptions(): ScanOptions {
  return {
    host: config.clamavHost,
    port: config.clamavPort,
    timeoutMs: config.clamavTimeoutMs,
  };
}

function sendCommand(payload: Buffer | string, options: ScanOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: options.host, port: options.port });
    const chunks: Buffer[] = [];
    let settled = false;
    const timer: { id?: NodeJS.Timeout } = {};

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer.id);
      socket.destroy();
      if (error) {
        reject(error);
        return;
      }
      const response = Buffer.concat(chunks).toString('utf8');
      resolve(response.split('\0')[0] ?? '');
    };

    timer.id = setTimeout(
      () => finish(new Error(`ClamAV timed out after ${options.timeoutMs} ms`)),
      options.timeoutMs,
    );

    socket.on('connect', () => socket.write(payload));
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      if (Buffer.concat(chunks).includes(0)) finish();
    });
    socket.on('end', () => finish());
    socket.on('error', (error) => finish(error));
  });
}

function instreamPayload(buffer: Buffer): Buffer {
  const parts: Buffer[] = [Buffer.from('zINSTREAM\0')];
  for (let offset = 0; offset < buffer.length; offset += CHUNK_SIZE) {
    const chunk = buffer.subarray(offset, offset + CHUNK_SIZE);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(chunk.length, 0);
    parts.push(length, chunk);
  }
  parts.push(Buffer.alloc(4));
  return Buffer.concat(parts);
}

export async function scanBuffer(
  buffer: Buffer,
  options: ScanOptions = defaultOptions(),
): Promise<void> {
  if (!options.host) {
    if (config.clamavRequired) {
      recordScan('unavailable');
      throw new AppError('Malware scanning is unavailable.', 503, 'SCAN_UNAVAILABLE');
    }
    return;
  }

  let response: string;
  try {
    response = await sendCommand(instreamPayload(buffer), options);
  } catch (error) {
    recordScan('unavailable');
    logger.error('security.scan.failed', {
      bytes: buffer.length,
      error: serializeError(error),
    });
    throw new AppError('Malware scanning is unavailable.', 503, 'SCAN_UNAVAILABLE');
  }

  const normalized = response.trim();
  if (/\bFOUND\b/.test(normalized)) {
    const signature = normalized.replace(/^stream:\s*/i, '').replace(/\s+FOUND$/i, '');
    recordScan('infected');
    logger.warn('security.scan.detected', {
      bytes: buffer.length,
      signature,
    });
    throw new AppError('The uploaded file failed the malware scan.', 422, 'MALWARE_DETECTED');
  }
  if (!/^stream:\s*OK$/i.test(normalized)) {
    recordScan('unavailable');
    logger.error('security.scan.invalid-response', { response: normalized.slice(0, 200) });
    throw new AppError('Malware scanning is unavailable.', 503, 'SCAN_UNAVAILABLE');
  }
  recordScan('clean');
}

export async function scanUploads(
  files: Array<{ buffer: Buffer; originalname?: string }>,
): Promise<void> {
  for (const file of files) {
    await scanBuffer(file.buffer);
  }
}

export async function checkScanHealth(): Promise<ScanHealth> {
  const enabled = Boolean(config.clamavHost);
  if (!enabled) {
    return {
      enabled,
      required: config.clamavRequired,
      healthy: !config.clamavRequired,
    };
  }

  try {
    const response = await sendCommand('zPING\0', {
      ...defaultOptions(),
      timeoutMs: Math.min(config.clamavTimeoutMs, 3000),
    });
    return {
      enabled,
      required: config.clamavRequired,
      healthy: response.trim().toUpperCase() === 'PONG',
    };
  } catch {
    return { enabled, required: config.clamavRequired, healthy: false };
  }
}
