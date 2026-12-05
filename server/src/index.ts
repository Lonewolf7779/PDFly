import { closeAccounts, initAccounts } from './accounts/service';
import { createApp } from './app';
import { config } from './config';
import { logger, serializeError } from './logger';
import { verifyOperations } from './operations/ledger';
import { closePipeline, startDispatchRecovery, startInlineWorker } from './pipeline';

async function main(): Promise<void> {
  await verifyOperations();
  await initAccounts();
  startDispatchRecovery();
  if (config.workerInline) startInlineWorker();

  const app = createApp();
  const server = app.listen(config.port, config.host, () => {
    logger.info('server.ready', {
      url: `http://${config.host}:${config.port}`,
      environment: config.isProduction ? 'production' : 'development',
      worker: config.workerInline ? 'inline' : 'external',
      queue: config.queueDriver,
      storage: config.storageDriver,
      accounts: config.databaseUrl ? 'postgres' : 'memory',
    });
  });

  server.requestTimeout = config.requestTimeoutMs;
  server.headersTimeout = config.headersTimeoutMs;
  server.keepAliveTimeout = config.keepAliveTimeoutMs;
  server.maxRequestsPerSocket = 1_000;

  let shuttingDown = false;

  function shutdown(signal: NodeJS.Signals): void {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server.shutdown.started', { signal, timeoutMs: config.shutdownTimeoutMs });

    const forceExit = setTimeout(() => {
      logger.error('server.shutdown.forced', { timeoutMs: config.shutdownTimeoutMs });
      server.closeAllConnections();
      process.exit(1);
    }, config.shutdownTimeoutMs);
    forceExit.unref();

    server.close(async (error) => {
      clearTimeout(forceExit);
      if (error) {
        logger.error('server.shutdown.failed', { error: serializeError(error) });
        process.exit(1);
      }
      try {
        await closePipeline();
        await closeAccounts();
      } catch (cleanupError) {
        logger.error('server.shutdown.cleanupFailed', {
          error: serializeError(cleanupError),
        });
      }
      logger.info('server.shutdown.complete');
      process.exit(0);
    });
  }

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

process.on('unhandledRejection', (reason) => {
  logger.error('process.unhandledRejection', { error: serializeError(reason) });
});

main().catch((error) => {
  logger.error('server.startup.failed', { error: serializeError(error) });
  process.exit(1);
});
