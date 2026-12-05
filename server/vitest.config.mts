import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    testTimeout: 30000,
    maxWorkers: 3,
    include: ['tests/**/*.test.ts'],
    env: {
      RATE_LIMIT_MAX: '1000',
      RATE_LIMIT_WINDOW_MIN: '1',
      JOB_CREATE_RATE_LIMIT_MAX: '1000',
      JOB_STATUS_RATE_LIMIT_MAX: '10000',
      QUEUE_DRIVER: 'memory',
      WORKER_INLINE: 'true',
      STORAGE_DIR: path.join(os.tmpdir(), 'pdfly-tests-storage'),
      JOB_TTL_MIN: '5',
    },
  },
});
