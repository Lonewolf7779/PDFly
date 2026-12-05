import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const repoRoot = path.resolve(__dirname, '../..');
const sourcePath = path.join(repoRoot, 'client/src/editorExportCache.ts');
const compiledPath = path.join(repoRoot, 'client/.tmp-editorExportCache.d009a.test.mjs');
const require = createRequire(__filename);

type CacheInstance = {
  has(key: string): boolean;
  readonly size: number;
  readonly retainedBytes: number;
};

type CacheConstructor = new (maxBlobBytes?: number) => CacheInstance;

type ControllerInstance = {
  save(request: {
    key: string;
    downloadName: string;
    exportChanges: () => Promise<Blob>;
  }): Promise<{ status: string }>;
  hasCached(key: string): boolean;
  reset(): void;
};

type ControllerConstructor = new (
  cache: CacheInstance,
  downloader: (blob: Blob, downloadName: string) => void,
) => ControllerInstance;

let EditorExportCache: CacheConstructor;
let EditorExportController: ControllerConstructor;
let createEditorExportCacheKey: (
  state: { sessionId: string; sourceSignature: string },
  fingerprint: string,
) => string;

beforeAll(async () => {
  const esbuild = require('esbuild') as typeof import('esbuild');
  await esbuild.build({
    entryPoints: [sourcePath],
    outfile: compiledPath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    logLevel: 'silent',
  });
  const mod = (await import(pathToFileURL(compiledPath).href)) as {
    EditorExportCache: CacheConstructor;
    EditorExportController: ControllerConstructor;
    createEditorExportCacheKey: typeof createEditorExportCacheKey;
  };
  EditorExportCache = mod.EditorExportCache;
  EditorExportController = mod.EditorExportController;
  createEditorExportCacheKey = mod.createEditorExportCacheKey;
}, 60000);

afterAll(async () => {
  if (existsSync(compiledPath)) {
    await import('node:fs/promises').then((fs) => fs.unlink(compiledPath).catch(() => {}));
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('D009A editor export cache/controller', () => {
  it('builds a stable cache key from session, source signature, and fingerprint', () => {
    expect(
      createEditorExportCacheKey(
        { sessionId: 'session-1', sourceSignature: 'file.pdf|10|20' },
        'abc123',
      ),
    ).toBe('session-1|file.pdf%7C10%7C20|abc123');
  });

  it('re-downloads cached result without re-exporting or changing cache key', async () => {
    const cache = new EditorExportCache(1024 * 1024);
    const downloads: string[] = [];
    const controller = new EditorExportController(cache, (blob, name) => {
      downloads.push(`${name}:${blob.size}`);
    });
    const exportChanges = vi.fn(async () => new Blob(['pdf-1']));

    const first = await controller.save({
      key: 'k1',
      downloadName: 'a.pdf',
      exportChanges,
    });
    const second = await controller.save({
      key: 'k1',
      downloadName: 'a.pdf',
      exportChanges,
    });

    expect(first.status).toBe('exported');
    expect(second.status).toBe('cached');
    expect(exportChanges).toHaveBeenCalledTimes(1);
    expect(downloads).toEqual(['a.pdf:5', 'a.pdf:5']);
  });

  it('invalidates cache when document fingerprint key changes', async () => {
    const controller = new EditorExportController(new EditorExportCache(1024 * 1024), () => {});
    const exportA = vi.fn(async () => new Blob(['a']));
    const exportB = vi.fn(async () => new Blob(['bb']));

    await controller.save({ key: 'k1', downloadName: 'a.pdf', exportChanges: exportA });
    await controller.save({ key: 'k2', downloadName: 'a.pdf', exportChanges: exportB });

    expect(exportA).toHaveBeenCalledTimes(1);
    expect(exportB).toHaveBeenCalledTimes(1);
  });

  it('recovers after failed export and does not cache failure', async () => {
    const controller = new EditorExportController(new EditorExportCache(1024 * 1024), () => {});
    const fail = vi.fn(async () => {
      throw new Error('boom');
    });
    const ok = vi.fn(async () => new Blob(['ok']));

    await expect(
      controller.save({ key: 'k1', downloadName: 'a.pdf', exportChanges: fail }),
    ).rejects.toThrow('boom');
    expect(controller.hasCached('k1')).toBe(false);

    const result = await controller.save({ key: 'k1', downloadName: 'a.pdf', exportChanges: ok });
    expect(result.status).toBe('exported');
    expect(fail).toHaveBeenCalledTimes(1);
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('dedupes concurrent exports for the same fingerprint key', async () => {
    const downloads: string[] = [];
    const controller = new EditorExportController(new EditorExportCache(1024 * 1024), (_b, name) => {
      downloads.push(name);
    });
    const gate = deferred<Blob>();
    const exportChanges = vi.fn(() => gate.promise);

    const p1 = controller.save({ key: 'k1', downloadName: 'a.pdf', exportChanges });
    const p2 = controller.save({ key: 'k1', downloadName: 'a.pdf', exportChanges });
    expect(exportChanges).toHaveBeenCalledTimes(1);

    gate.resolve(new Blob(['done']));
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.status).toBe('exported');
    expect(r2.status).toBe('exported');
    expect(downloads).toEqual(['a.pdf']);
    expect(controller.hasCached('k1')).toBe(true);
  });

  it('marks stale in-flight export when reset/document switch happens', async () => {
    const downloads: string[] = [];
    const controller = new EditorExportController(new EditorExportCache(1024 * 1024), (_b, name) => {
      downloads.push(name);
    });
    const gate = deferred<Blob>();
    const pending = controller.save({
      key: 'k1',
      downloadName: 'a.pdf',
      exportChanges: vi.fn(() => gate.promise),
    });

    controller.reset();
    gate.resolve(new Blob(['late']));
    const result = await pending;

    expect(result.status).toBe('stale');
    expect(downloads).toEqual([]);
    expect(controller.hasCached('k1')).toBe(false);
  });

  it('enforces single-entry bounded cache and does not retain oversized blobs', async () => {
    const cache = new EditorExportCache(4);
    const controller = new EditorExportController(cache, () => {});

    const result = await controller.save({
      key: 'k1',
      downloadName: 'a.pdf',
      exportChanges: async () => new Blob(['too-large']),
    });

    expect(result.status).toBe('exported');
    expect(cache.has('k1')).toBe(false);
    expect(cache.size).toBe(0);
    expect(cache.retainedBytes).toBe(0);
  });
});
