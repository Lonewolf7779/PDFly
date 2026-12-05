import { closeOperations, verifyOperations } from './operations/ledger';
import { processDurableJob, startDispatch, stopDispatch } from './operations/jobs';
import { config } from './config';
import { documentExecutionService } from './execution';
import { logger, serializeError } from './logger';
import { startCleanup } from './pipeline/cleanup';
import { processJob } from './pipeline/processor';
import { createJobQueue } from './pipeline/queue';
import { closeSecretStore } from './pipeline/secrets';
import { createJobStore } from './pipeline/store';

const store = createJobStore();
const queue = createJobQueue();

async function start(): Promise<void> {
  await verifyOperations();
  startDispatch(id => queue.enqueue(id));
  queue.start(async id => {
    if (!await processDurableJob(id)) await processJob(store, id);
  });
  startCleanup();
  logger.info('worker.ready', {
    queueDriver: config.queueDriver,
    storageDriver: config.storageDriver,
    concurrency: config.workerConcurrency,
  });

}
void start().catch(() => { logger.error('worker.startup.failed'); process.exit(1); });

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
    await stopDispatch();
    await queue.close();
    await closeOperations();
    await documentExecutionService.close();
    await closeSecretStore();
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
