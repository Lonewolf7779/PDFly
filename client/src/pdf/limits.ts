export type BrowserRenderPolicy = {
  maxDocumentBytes: number;
  maxBrowserPages: number;
  serverExportMaxPages: number;
  maxPageDimensionPt: number;
  minPageDimensionPt: number;
  maxCanvasDimensionPx: number;
  maxSingleCanvasPixels: number;
  maxTotalRetainedCanvasPixels: number;
  maxConcurrentPageRenders: number;
  maxConcurrentThumbnailRenders: number;
  maxThumbnailCacheEntries: number;
  thumbnailTargetWidthPx: number;
  maxEffectiveDpr: number;
  overscanPages: number;
};

export const DEFAULT_BROWSER_RENDER_POLICY: BrowserRenderPolicy = {
  maxDocumentBytes: 100 * 1024 * 1024, // 100 MB upload/open safety ceiling
  maxBrowserPages: 200, // Virtualized browser viewing limit (export remains capped at 60)
  serverExportMaxPages: 60, // Existing server export limit preserved per Directive 008 Stage F
  maxPageDimensionPt: 5040, // 70 in max PDF point span
  minPageDimensionPt: 1,
  maxCanvasDimensionPx: 4096,
  maxSingleCanvasPixels: 8_388_608, // 8 MP max per page canvas
  maxTotalRetainedCanvasPixels: 36_000_000, // 36 MP aggregate across mounted canvases
  maxConcurrentPageRenders: 2, // Conservative concurrency limit
  maxConcurrentThumbnailRenders: 1,
  maxThumbnailCacheEntries: 40, // Bounded LRU thumbnail cache
  thumbnailTargetWidthPx: 140,
  maxEffectiveDpr: 2.0,
  overscanPages: 1,
};

/**
 * Adapts rendering resource limits downwards on constrained client devices
 * (e.g. mobile phones or low-RAM tablets reporting navigator.deviceMemory <= 2 GB or <= 2 CPU cores).
 */
export function resolveAdaptiveBrowserPolicy(
  env?: { deviceMemoryGb?: number; hardwareConcurrency?: number },
  overrides?: Partial<BrowserRenderPolicy>,
): BrowserRenderPolicy {
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }) : undefined;
  const memGb = env?.deviceMemoryGb ?? nav?.deviceMemory;
  const cores = env?.hardwareConcurrency ?? nav?.hardwareConcurrency;

  const isConstrained =
    (typeof memGb === 'number' && memGb > 0 && memGb <= 2) ||
    (typeof cores === 'number' && cores > 0 && cores <= 2);

  if (isConstrained) {
    return {
      ...DEFAULT_BROWSER_RENDER_POLICY,
      maxBrowserPages: 120,
      maxCanvasDimensionPx: 2560,
      maxSingleCanvasPixels: 4_194_304, // 4 MP
      maxTotalRetainedCanvasPixels: 16_000_000, // 16 MP
      maxConcurrentPageRenders: 1,
      maxThumbnailCacheEntries: 20,
      maxEffectiveDpr: 1.25,
      overscanPages: 1,
      ...overrides,
    };
  }

  return {
    ...DEFAULT_BROWSER_RENDER_POLICY,
    ...overrides,
  };
}
