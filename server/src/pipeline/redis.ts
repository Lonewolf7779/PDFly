import IORedis from 'ioredis';
import { config } from '../config';

export function createRedisConnection(mode: 'command' | 'worker' = 'command'): IORedis {
  if (!config.redisUrl) {
    throw new Error('REDIS_URL is required when QUEUE_DRIVER=redis.');
  }
  return new IORedis(config.redisUrl, {
    maxRetriesPerRequest: mode === 'worker' ? null : 1,
    ...(mode === 'command' ? { commandTimeout: 5000 } : {}),
    enableReadyCheck: true,
    lazyConnect: false,
  });
}
