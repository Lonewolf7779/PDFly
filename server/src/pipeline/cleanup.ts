import { config } from '../config';
import { logger, serializeError } from '../logger';
import { storage } from '../storage';

let cleanupTimer: NodeJS.Timeout | undefined;

async function cleanupExpired(): Promise<void> {
  const cutoff = Date.now() - config.jobTtlSeconds * 1000;
  const [inputs, outputs, replay] = await Promise.all([
    storage.cleanupOlderThan('inputs', cutoff),
    storage.cleanupOlderThan('outputs', cutoff),
    storage.cleanupOlderThan('replay', Date.now()-900_000),
  ]);
  if (inputs > 0 || outputs > 0 || replay > 0) {
    logger.info('storage.cleanup.complete', { inputs, outputs, cutoff });
  }
}

export function startCleanup(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    void cleanupExpired().catch((error) => {
      logger.error('storage.cleanup.failed', { error: serializeError(error) });
    });
  }, config.cleanupIntervalMs);
  cleanupTimer.unref();
  void cleanupExpired().catch((error) => {
    logger.error('storage.cleanup.failed', { error: serializeError(error) });
  });
}
