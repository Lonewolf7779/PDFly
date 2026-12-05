import type { EditorDocumentState } from './editorState';

export const DEFAULT_MAX_CACHED_EXPORT_BYTES = 32 * 1024 * 1024;

export type EditorExportCacheEntry = {
  key: string;
  blob: Blob;
  downloadName: string;
  createdAt: number;
};

export type EditorExportDownloadDeps = {
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  clickAnchor?: (url: string, downloadName: string) => void;
  scheduleRevoke?: (revoke: () => void) => void;
};

export type EditorExportRequest = {
  key: string;
  downloadName: string;
  exportChanges: () => Promise<Blob>;
};

export type EditorExportResult =
  | { status: 'cached' }
  | { status: 'exported' }
  | { status: 'stale' };

export function createEditorExportCacheKey(
  state: Pick<EditorDocumentState, 'sessionId' | 'sourceSignature'>,
  fingerprint: string,
): string {
  return [
    encodeURIComponent(state.sessionId),
    encodeURIComponent(state.sourceSignature),
    fingerprint,
  ].join('|');
}

export function downloadEditorBlob(
  blob: Blob,
  downloadName: string,
  deps: EditorExportDownloadDeps = {},
): string {
  const createObjectURL =
    deps.createObjectURL ?? ((value: Blob) => URL.createObjectURL(value));
  const revokeObjectURL =
    deps.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url));
  const clickAnchor =
    deps.clickAnchor ??
    ((url: string, name: string) => {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    });
  const scheduleRevoke =
    deps.scheduleRevoke ?? ((revoke: () => void) => window.setTimeout(revoke, 1000));

  const url = createObjectURL(blob);
  clickAnchor(url, downloadName);
  scheduleRevoke(() => revokeObjectURL(url));
  return url;
}

export class EditorExportCache {
  private readonly entries = new Map<string, EditorExportCacheEntry>();

  constructor(
    private readonly maxBlobBytes = DEFAULT_MAX_CACHED_EXPORT_BYTES,
    private readonly maxEntries = 3,
  ) {}

  get(key: string): EditorExportCacheEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  has(key: string): boolean {
    return this.get(key) !== null;
  }

  set(key: string, blob: Blob, downloadName: string): boolean {
    if (!Number.isFinite(this.maxBlobBytes) || this.maxBlobBytes <= 0 || blob.size > this.maxBlobBytes) {
      this.entries.delete(key);
      this.evictToBudget();
      return false;
    }
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, { key, blob, downloadName, createdAt: Date.now() });
    this.evictToBudget();
    return this.entries.has(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  get retainedBytes(): number {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.blob.size;
    return total;
  }

  private evictToBudget(): void {
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
    }
    while (this.retainedBytes > this.maxBlobBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
    }
  }
}

type EditorExportFlight = {
  key: string;
  generation: number;
  promise: Promise<EditorExportResult>;
};

export class EditorExportController {
  private generation = 0;
  private readonly flights = new Map<string, EditorExportFlight>();

  constructor(
    private readonly cache: EditorExportCache,
    private readonly download: (
      blob: Blob,
      downloadName: string,
    ) => void = downloadEditorBlob,
  ) {}

  hasCached(key: string): boolean {
    return this.cache.has(key);
  }

  isInFlight(key: string): boolean {
    return this.flights.has(key);
  }

  async save(request: EditorExportRequest): Promise<EditorExportResult> {
    const cached = this.cache.get(request.key);
    if (cached) {
      this.download(cached.blob, cached.downloadName);
      return { status: 'cached' };
    }
    const existing = this.flights.get(request.key);
    if (existing) return existing.promise;

    const generation = this.generation;
    const currentFlight: EditorExportFlight = {
      key: request.key,
      generation,
      promise: Promise.resolve({ status: 'stale' }),
    };
    this.flights.set(request.key, currentFlight);

    currentFlight.promise = (async (): Promise<EditorExportResult> => {
      try {
        const blob = await request.exportChanges();
        if (generation !== this.generation) return { status: 'stale' };
        this.cache.set(request.key, blob, request.downloadName);
        this.download(blob, request.downloadName);
        return { status: 'exported' };
      } catch (error) {
        if (generation !== this.generation) return { status: 'stale' };
        throw error;
      } finally {
        if (this.flights.get(request.key) === currentFlight) {
          this.flights.delete(request.key);
        }
      }
    })();

    return currentFlight.promise;
  }

  reset(): void {
    this.generation += 1;
    this.flights.clear();
    this.cache.clear();
  }
}

export function createEditorExportController(
  download: (blob: Blob, downloadName: string) => void = downloadEditorBlob,
  maxBlobBytes = DEFAULT_MAX_CACHED_EXPORT_BYTES,
): EditorExportController {
  return new EditorExportController(new EditorExportCache(maxBlobBytes), download);
}
