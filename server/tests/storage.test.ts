import { access, utimes } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { config } from '../src/config';
import { storage } from '../src/storage';

describe('Storage cleanup', () => {
  it('removes objects older than the cutoff', async () => {
    const key = 'tests/old/file.txt';
    await storage.put(key, Buffer.from('old'), 'text/plain');
    const full = path.join(config.storageDir, key);
    const old = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(full, old, old);

    const removed = await storage.cleanupOlderThan('tests', Date.now() - 5 * 60 * 1000);

    expect(removed).toBe(1);
    await expect(access(full)).rejects.toBeTruthy();
  });
});
