import IORedis from 'ioredis';
import { config } from '../config';

export function createRedisConnection(): IORedis {
  if (!config.redisUrl) {
    throw new Error('REDIS_URL is required when QUEUE_DRIVER=redis.');
  }
  return new IORedis(config.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
  });
}
