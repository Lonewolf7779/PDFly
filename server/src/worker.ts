import { config } from './config';
import { logger, serializeError } from './logger';
import { startCleanup } from './pipeline/cleanup';
import { processJob } from './pipeline/processor';
import { createJobQueue } from './pipeline/queue';
import { createJobStore } from './pipeline/store';

const store = createJobStore();
const queue = createJobQueue();

queue.start((jobId) => processJob(store, jobId));
startCleanup();
logger.info('worker.ready', {
  queueDriver: config.queueDriver,
  storageDriver: config.storageDriver,
  concurrency: config.workerConcurrency,
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('worker.shutdown.started', { signal, timeoutMs: config.shutdownTimeoutMs });
  const forceExit = setTimeout(() => {
    logger.error('worker.shutdown.forced', { timeoutMs: config.shutdownTimeoutMs });
    process.exit(1);
  }, config.shutdownTimeoutMs);
  forceExit.unref();
  try {
    await queue.close();
    clearTimeout(forceExit);
    logger.info('worker.shutdown.complete');
    process.exit(0);
  } catch (error) {
    clearTimeout(forceExit);
    logger.error('worker.shutdown.failed', { error: serializeError(error) });
    process.exit(1);
  }
}

process.on('SIGTERM', (signal) => void shutdown(signal));
process.on('SIGINT', (signal) => void shutdown(signal));
process.on('unhandledRejection', (reason) => {
  logger.error('process.unhandledRejection', { error: serializeError(reason) });
});
