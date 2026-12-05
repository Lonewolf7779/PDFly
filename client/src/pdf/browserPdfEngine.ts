/* eslint-disable @typescript-eslint/no-explicit-any --
 * pdfjs-dist is loaded via dynamic import and accepts injected test doubles (pdfjsModule, canvasFactory);
 * its PDFDocumentProxy / RenderTask / PDFWorker shapes are consumed through a narrow, runtime-validated surface.
 */
import {
  CoordinateSpaceError,
  applyNestedViewCrop,
  clampUnit,
  combineRotations,
  computeCanvasBackingStore,
  extractProjectedTextBlocks,
  getViewDimensionsPt,
  normalizeCropRect,
  parseSupportedRotation,
  pdfBoxToViewNormalizedRect,
  pdfViewArrayToBox,
  validateUserUnit,
  type PdfBox,
  type ProjectedTextRun,
  type SupportedRotation,
  type ViewRect,
} from './coordinates';
import {
  resolveAdaptiveBrowserPolicy,
  type BrowserRenderPolicy,
} from './limits';

export type BrowserPdfErrorCode =
  | 'INVALID_PDF'
  | 'EMPTY_PDF'
  | 'CORRUPT_PDF'
  | 'PASSWORD_REQUIRED'
  | 'ENCRYPTED_PDF'
  | 'TOO_MANY_PAGES'
  | 'FILE_TOO_LARGE'
  | 'PAGE_DIMENSIONS_EXCEEDED'
  | 'UNSUPPORTED_COORDINATE_SPACE'
  | 'WORKER_INIT_FAILED'
  | 'MEMORY_LIMIT_EXCEEDED'
  | 'RENDER_CANCELLED'
  | 'SESSION_DISPOSED';

export class BrowserPdfError extends Error {
  readonly code: BrowserPdfErrorCode;

  constructor(code: BrowserPdfErrorCode, message: string) {
    super(message);
    this.name = 'BrowserPdfError';
    this.code = code;
  }
}

export type BrowserExtractedField = {
  name: string;
  type: 'text' | 'checkbox';
  value: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type BrowserPageGeometry = {
  sourceIndex: number;
  mediaBox: PdfBox;
  initialCropBox: PdfBox;
  intrinsicRotation: SupportedRotation;
  userUnit: number;
  baseViewWidthPt: number;
  baseViewHeightPt: number;
};

export type RenderPriority = 0 | 1 | 2; // 0 = active page, 1 = visible viewport, 2 = overscan

export type CanvasLike = {
  width: number;
  height: number;
  getContext: (contextId: '2d', options?: unknown) => any;
  toBlob?: (callback: (blob: Blob | null) => void, type?: string, quality?: number) => void;
  toDataURL?: (type?: string, quality?: number) => string;
};

export type RenderPageRequest = {
  slotId: string;
  sourceIndex: number;
  canvas: CanvasLike;
  extraRotation?: number;
  crop?: ViewRect;
  displayWidthPx: number;
  displayHeightPx: number;
  devicePixelRatio?: number;
  priority: RenderPriority;
  onEvicted?: () => void;
};

export type RenderPageOutcome = {
  status: 'rendered' | 'cancelled';
  backingWidthPx?: number;
  backingHeightPx?: number;
  effectiveDpr?: number;
  durationMs?: number;
};

export type EngineTelemetry = {
  numPages: number;
  isDisposed: boolean;
  workerActive: boolean;
  retainedCanvasCount: number;
  retainedCanvasPixels: number;
  peakRetainedCanvasPixels: number;
  activePageRenders: number;
  queuedPageRenders: number;
  completedPageRenders: number;
  cancelledPageRenders: number;
  staleRejectedCount: number;
  thumbnailCacheSize: number;
  thumbnailEvictions: number;
};

export type BrowserPdfOpenOptions = {
  policy?: Partial<BrowserRenderPolicy>;
  cMapUrl?: string;
  standardFontDataUrl?: string;
  /** Optional overrides for deterministic headless unit testing */
  pdfjsModule?: any;
  disableWorkerForTestsOnly?: boolean;
  workerFactoryForTestsOnly?: (url: string) => Worker;
  createScratchCanvas?: (width: number, height: number) => CanvasLike;
  /** pdfjs-dist 4.x document-level canvas factory class (used for internal temporary/image canvases) */
  CanvasFactory?: new (...args: any[]) => any;
  canvasFactory?: {
    create: (width: number, height: number) => { canvas: CanvasLike; context: any };
    reset?: (entry: { canvas: CanvasLike; context: any }, width: number, height: number) => void;
    destroy: (entry: { canvas: CanvasLike; context: any }) => void;
  };
};

type QueuedPageJob = {
  req: RenderPageRequest;
  generation: number;
  enqueuedAt: number;
  resolve: (res: RenderPageOutcome) => void;
  reject: (err: unknown) => void;
};

type QueuedThumbJob = {
  cacheKey: string;
  sourceIndex: number;
  extraRotation: number;
  crop?: ViewRect;
  resolve: (url: string) => void;
  reject: (err: unknown) => void;
};

type RetainedSlotEntry = {
  slotId: string;
  canvas: CanvasLike;
  pixels: number;
  priority: RenderPriority;
  lastTouchedMs: number;
  onEvicted?: () => void;
};

async function loadPdfjsBrowserModule(override?: any): Promise<{ pdfjs: any; workerUrl?: string }> {
  if (override) {
    return { pdfjs: override };
  }
  const [pdfjs, workerAsset] = await Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]);
  return {
    pdfjs,
    workerUrl: typeof workerAsset?.default === 'string' ? workerAsset.default : undefined,
  };
}

function hasPdfMagicBytes(head: Uint8Array): boolean {
  //ISO 32000 permits %PDF- within the first 1024 bytes
  const limit = Math.min(head.length, 1024);
  for (let i = 0; i <= limit - 5; i += 1) {
    if (
      head[i] === 0x25 && // %
      head[i + 1] === 0x50 && // P
      head[i + 2] === 0x44 && // D
      head[i + 3] === 0x46 && // F
      head[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

function classifyPdfLoadError(err: unknown): BrowserPdfError {
  if (err instanceof BrowserPdfError) return err;
  if (err instanceof CoordinateSpaceError) {
    return new BrowserPdfError('UNSUPPORTED_COORDINATE_SPACE', err.message);
  }
  const name = String((err as { name?: unknown })?.name ?? '');
  const message = String((err as { message?: unknown })?.message ?? 'Could not open PDF document.');

  if (name === 'PasswordException' || /password/i.test(message)) {
    return new BrowserPdfError(
      'PASSWORD_REQUIRED',
      'This PDF is password-protected or encrypted and cannot be opened in the editor.',
    );
  }
  if (name === 'InvalidPDFException' || name === 'FormatError' || /invalid pdf|corrupt|xref/i.test(message)) {
    return new BrowserPdfError(
      'CORRUPT_PDF',
      'This PDF file is corrupted or malformed and cannot be rendered safely.',
    );
  }
  return new BrowserPdfError('CORRUPT_PDF', 'Could not parse this PDF document safely.');
}

function normalizeCheckboxValue(raw: unknown): string {
  const s = String(raw ?? '').toLowerCase().replace(/^\//, '');
  return ['yes', 'on', 'true', '1', 'x'].includes(s) ? 'X' : '';
}

export class BrowserPdfSession {
  readonly policy: BrowserRenderPolicy;
  readonly geometries: ReadonlyArray<BrowserPageGeometry>;

  private readonly pdfDoc: any;
  private readonly loadingTask: any;
  private rawWorker: Worker | null;
  private pdfWorker: any;
  private readonly createScratchCanvasFn: (width: number, height: number) => CanvasLike;
  private readonly customCanvasFactory?: BrowserPdfOpenOptions['canvasFactory'];

  private disposed = false;
  private readonly slotGenerations = new Map<string, number>();
  private readonly activeTasks = new Map<string, { cancel: () => void; generation: number }>();
  private readonly pageQueue: QueuedPageJob[] = [];
  private activePageRenderCount = 0;

  private readonly retainedCanvases = new Map<string, RetainedSlotEntry>();
  private retainedPixels = 0;
  private peakRetainedPixels = 0;
  private completedRenders = 0;
  private cancelledRenders = 0;
  private staleRejections = 0;

  private readonly thumbCache = new Map<string, { url: string; isObjectUrl: boolean }>();
  private readonly thumbInFlight = new Map<string, Promise<string>>();
  private readonly thumbQueue: QueuedThumbJob[] = [];
  private activeThumbRenderCount = 0;
  private thumbEvictions = 0;

  private readonly metadataCache = new Map<
    string,
    Promise<{ textBlocks: ProjectedTextRun[]; fields: BrowserExtractedField[] }>
  >();

  private constructor(params: {
    policy: BrowserRenderPolicy;
    pdfDoc: any;
    loadingTask: any;
    rawWorker: Worker | null;
    pdfWorker: any;
    geometries: BrowserPageGeometry[];
    createScratchCanvasFn: (w: number, h: number) => CanvasLike;
    customCanvasFactory?: BrowserPdfOpenOptions['canvasFactory'];
  }) {
    this.policy = params.policy;
    this.pdfDoc = params.pdfDoc;
    this.loadingTask = params.loadingTask;
    this.rawWorker = params.rawWorker;
    this.pdfWorker = params.pdfWorker;
    this.geometries = params.geometries;
    this.createScratchCanvasFn = params.createScratchCanvasFn;
    this.customCanvasFactory = params.customCanvasFactory;
  }

  static async open(
    input: File | Blob | Uint8Array | ArrayBuffer,
    options: BrowserPdfOpenOptions = {},
  ): Promise<BrowserPdfSession> {
    const policy = resolveAdaptiveBrowserPolicy(undefined, options.policy);

    const byteLength =
      input instanceof Uint8Array
        ? input.byteLength
        : input instanceof ArrayBuffer
          ? input.byteLength
          : input.size;

    if (byteLength === 0) {
      throw new BrowserPdfError('EMPTY_PDF', 'Uploaded PDF file is empty.');
    }
    if (byteLength > policy.maxDocumentBytes) {
      throw new BrowserPdfError(
        'FILE_TOO_LARGE',
        `PDF exceeds the ${Math.round(policy.maxDocumentBytes / (1024 * 1024))} MB browser safety limit.`,
      );
    }

    // Fast magic-byte precheck before reading full buffer or spawning Worker
    let dataBytes: Uint8Array;
    if (input instanceof Uint8Array) {
      if (!hasPdfMagicBytes(input.subarray(0, Math.min(1024, input.byteLength)))) {
        throw new BrowserPdfError('INVALID_PDF', 'Selected file does not have a valid %PDF- header.');
      }
      // Copy only if needed so PDF.js worker transfer cannot detach a caller-owned test buffer unexpectedly
      dataBytes = new Uint8Array(input.byteLength);
      dataBytes.set(input);
    } else if (input instanceof ArrayBuffer) {
      const view = new Uint8Array(input);
      if (!hasPdfMagicBytes(view.subarray(0, Math.min(1024, view.byteLength)))) {
        throw new BrowserPdfError('INVALID_PDF', 'Selected file does not have a valid %PDF- header.');
      }
      dataBytes = new Uint8Array(input.slice(0));
    } else {
      const headBuf = new Uint8Array(await input.slice(0, 1024).arrayBuffer());
      if (!hasPdfMagicBytes(headBuf)) {
        throw new BrowserPdfError('INVALID_PDF', 'Selected file does not have a valid %PDF- header.');
      }
      dataBytes = new Uint8Array(await input.arrayBuffer());
    }

    const { pdfjs, workerUrl } = await loadPdfjsBrowserModule(options.pdfjsModule);

    let rawWorker: Worker | null = null;
    let pdfWorker: any = null;

    if (!options.disableWorkerForTestsOnly || options.workerFactoryForTestsOnly) {
      if (!options.workerFactoryForTestsOnly && (typeof Worker === 'undefined' || !workerUrl)) {
        throw new BrowserPdfError(
          'WORKER_INIT_FAILED',
          'Browser Web Worker support is unavailable for isolated PDF rendering.',
        );
      }
      try {
        rawWorker = options.workerFactoryForTestsOnly
          ? options.workerFactoryForTestsOnly(workerUrl ?? 'test-worker.mjs')
          : new Worker(workerUrl!, { type: 'module' });
        pdfWorker = new pdfjs.PDFWorker({ port: rawWorker as unknown as Worker });
      } catch (err) {
        rawWorker?.terminate();
        throw new BrowserPdfError(
          'WORKER_INIT_FAILED',
          `Failed to initialize self-hosted PDF.js Web Worker: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const docParams: Record<string, unknown> = {
      data: dataBytes,
      isEvalSupported: false,
      enableXfa: false,
      cMapUrl: options.cMapUrl ?? '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: options.standardFontDataUrl ?? '/pdfjs/standard_fonts/',
      useSystemFonts: false,
      disableFontFace: Boolean(options.disableWorkerForTestsOnly),
      verbosity: 0,
      ...(pdfWorker ? { worker: pdfWorker } : {}),
      ...(options.CanvasFactory ? { CanvasFactory: options.CanvasFactory } : {}),
    };

    let loadingTask: any;
    let pdfDoc: any;
    try {
      loadingTask = pdfjs.getDocument(docParams);
      pdfDoc = await loadingTask.promise;
    } catch (err) {
      try {
        pdfWorker?.destroy?.();
      } catch {
        /* ignore */
      }
      rawWorker?.terminate();
      throw classifyPdfLoadError(err);
    }

    try {
      const numPages = Number(pdfDoc.numPages ?? 0);
      if (numPages <= 0) {
        throw new BrowserPdfError('EMPTY_PDF', 'This PDF contains no pages.');
      }
      if (numPages > policy.maxBrowserPages) {
        throw new BrowserPdfError(
          'TOO_MANY_PAGES',
          `Editor browser viewing supports at most ${policy.maxBrowserPages} pages (this PDF has ${numPages} pages).`,
        );
      }

      const geometries: BrowserPageGeometry[] = [];
      for (let idx = 0; idx < numPages; idx += 1) {
        const page = await pdfDoc.getPage(idx + 1);
        try {
          const activeBox = pdfViewArrayToBox(page.view as number[]);
          const userUnit = validateUserUnit(page.userUnit);
          const intrinsicRotation = parseSupportedRotation(page.rotate);
          const { viewWidthPt, viewHeightPt } = getViewDimensionsPt(activeBox, intrinsicRotation, userUnit);

          if (
            viewWidthPt < policy.minPageDimensionPt ||
            viewHeightPt < policy.minPageDimensionPt ||
            activeBox.width < policy.minPageDimensionPt ||
            activeBox.height < policy.minPageDimensionPt
          ) {
            throw new BrowserPdfError(
              'PAGE_DIMENSIONS_EXCEEDED',
              `Page ${idx + 1} has malformed or zero dimensions.`,
            );
          }
          if (
            viewWidthPt > policy.maxPageDimensionPt ||
            viewHeightPt > policy.maxPageDimensionPt ||
            activeBox.width > policy.maxPageDimensionPt ||
            activeBox.height > policy.maxPageDimensionPt
          ) {
            throw new BrowserPdfError(
              'PAGE_DIMENSIONS_EXCEEDED',
              `Page ${idx + 1} dimensions exceed the ${policy.maxPageDimensionPt} pt safety limit.`,
            );
          }

          geometries.push({
            sourceIndex: idx,
            mediaBox: activeBox,
            initialCropBox: activeBox,
            intrinsicRotation,
            userUnit,
            baseViewWidthPt: viewWidthPt,
            baseViewHeightPt: viewHeightPt,
          });
        } finally {
          page.cleanup?.();
        }
      }

      const defaultScratchFactory = (w: number, h: number): CanvasLike => {
        if (options.createScratchCanvas) {
          return options.createScratchCanvas(w, h);
        }
        const el = document.createElement('canvas');
        el.width = w;
        el.height = h;
        return el;
      };

      return new BrowserPdfSession({
        policy,
        pdfDoc,
        loadingTask,
        rawWorker,
        pdfWorker,
        geometries,
        createScratchCanvasFn: defaultScratchFactory,
        customCanvasFactory: options.canvasFactory,
      });
    } catch (err) {
      try {
        await pdfDoc?.destroy?.();
      } catch {
        /* ignore */
      }
      try {
        await loadingTask?.destroy?.();
      } catch {
        /* ignore */
      }
      try {
        pdfWorker?.destroy?.();
      } catch {
        /* ignore */
      }
      rawWorker?.terminate();
      throw classifyPdfLoadError(err);
    }
  }

  get numPages(): number {
    return this.geometries.length;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  getTelemetry(): EngineTelemetry {
    return {
      numPages: this.geometries.length,
      isDisposed: this.disposed,
      workerActive: !this.disposed && (this.rawWorker !== null || this.pdfWorker !== null),
      retainedCanvasCount: this.retainedCanvases.size,
      retainedCanvasPixels: this.retainedPixels,
      peakRetainedCanvasPixels: this.peakRetainedPixels,
      activePageRenders: this.activePageRenderCount,
      queuedPageRenders: this.pageQueue.length,
      completedPageRenders: this.completedRenders,
      cancelledPageRenders: this.cancelledRenders,
      staleRejectedCount: this.staleRejections,
      thumbnailCacheSize: this.thumbCache.size,
      thumbnailEvictions: this.thumbEvictions,
    };
  }

  computePageLayout(
    sourceIndex: number,
    extraRotation = 0,
    crop?: ViewRect,
  ): {
    activeCropBox: PdfBox;
    totalRotation: SupportedRotation;
    pageWidthPt: number;
    pageHeightPt: number;
    userUnit: number;
  } {
    const geom = this.geometries[sourceIndex];
    if (!geom) {
      throw new BrowserPdfError('CORRUPT_PDF', `Page ${sourceIndex + 1} out of range.`);
    }
    const totalRotation = combineRotations(geom.intrinsicRotation, extraRotation);
    const activeCropBox = crop
      ? applyNestedViewCrop(geom.initialCropBox, crop, totalRotation)
      : geom.initialCropBox;
    const { viewWidthPt, viewHeightPt } = getViewDimensionsPt(activeCropBox, totalRotation, geom.userUnit);
    return {
      activeCropBox,
      totalRotation,
      pageWidthPt: viewWidthPt,
      pageHeightPt: viewHeightPt,
      userUnit: geom.userUnit,
    };
  }

  /**
   * Extracts CTM-accurate text blocks and interactive field bounds on demand for a given page state.
   */
  async extractPageMetadata(
    sourceIndex: number,
    pageId: string,
    extraRotation = 0,
    crop?: ViewRect,
  ): Promise<{ textBlocks: ProjectedTextRun[]; fields: BrowserExtractedField[] }> {
    if (this.disposed) {
      throw new BrowserPdfError('SESSION_DISPOSED', 'PDF session has been disposed.');
    }
    const { activeCropBox, totalRotation, userUnit } = this.computePageLayout(
      sourceIndex,
      extraRotation,
      crop,
    );
    const cropKey = crop
      ? `${crop.x.toFixed(4)},${crop.y.toFixed(4)},${crop.width.toFixed(4)},${crop.height.toFixed(4)}`
      : 'full';
    const cacheKey = `${sourceIndex}:${totalRotation}:${cropKey}:${pageId}`;

    const cached = this.metadataCache.get(cacheKey);
    if (cached) return cached;

    const promise = (async () => {
      const page = await this.pdfDoc.getPage(sourceIndex + 1);
      try {
        const [rawAnnotations, textContent] = await Promise.all([
          page.getAnnotations({ intent: 'display' }),
          page.getTextContent(),
        ]);

        const textBlocks = extractProjectedTextBlocks(
          textContent,
          activeCropBox,
          totalRotation,
          pageId,
          userUnit,
        );

        const fields: BrowserExtractedField[] = [];
        for (const ann of Array.isArray(rawAnnotations) ? rawAnnotations : []) {
          if (!ann || !ann.fieldName || !Array.isArray(ann.rect) || ann.rect.length < 4) continue;
          const rawBox = pdfViewArrayToBox(ann.rect as number[]);
          const viewRect = pdfBoxToViewNormalizedRect(rawBox, activeCropBox, totalRotation);
          if (
            viewRect.x + viewRect.width <= 0 ||
            viewRect.x >= 1 ||
            viewRect.y + viewRect.height <= 0 ||
            viewRect.y >= 1
          ) {
            continue;
          }
          const bx = clampUnit(viewRect.x, 0, 0.99);
          const by = clampUnit(viewRect.y, 0, 0.99);
          fields.push({
            name: String(ann.fieldName),
            type: Boolean(ann.checkBox) || ann.fieldType === 'Btn' ? 'checkbox' : 'text',
            value:
              Boolean(ann.checkBox) || ann.fieldType === 'Btn'
                ? normalizeCheckboxValue(ann.fieldValue)
                : String(ann.fieldValue ?? ''),
            x: bx,
            y: by,
            width: clampUnit(viewRect.width, 0.01, 1 - bx),
            height: clampUnit(viewRect.height, 0.01, 1 - by),
          });
        }

        return { textBlocks, fields };
      } finally {
        page.cleanup?.();
      }
    })();

    this.metadataCache.set(cacheKey, promise);
    try {
      return await promise;
    } catch (err) {
      this.metadataCache.delete(cacheKey);
      throw err;
    }
  }

  private bumpSlotGeneration(slotId: string): number {
    const next = (this.slotGenerations.get(slotId) ?? 0) + 1;
    this.slotGenerations.set(slotId, next);
    return next;
  }

  /**
   * Cancels any queued or in-flight page render for slotId without releasing an already-painted canvas.
   */
  cancelPageRender(slotId: string): void {
    this.bumpSlotGeneration(slotId);

    for (let i = this.pageQueue.length - 1; i >= 0; i -= 1) {
      if (this.pageQueue[i].req.slotId === slotId) {
        const [removed] = this.pageQueue.splice(i, 1);
        this.cancelledRenders += 1;
        removed.resolve({ status: 'cancelled' });
      }
    }

    const active = this.activeTasks.get(slotId);
    if (active) {
      this.activeTasks.delete(slotId);
      this.cancelledRenders += 1;
      try {
        active.cancel();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Releases an offscreen page canvas backing store (width=0, height=0) and cancels pending renders.
   */
  releaseCanvasSlot(slotId: string): void {
    this.cancelPageRender(slotId);
    const entry = this.retainedCanvases.get(slotId);
    if (entry) {
      this.retainedCanvases.delete(slotId);
      this.retainedPixels = Math.max(0, this.retainedPixels - entry.pixels);
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    }
  }

  private enforceRetainedPixelBudget(incomingSlotId: string, incomingPixels: number): void {
    if (incomingPixels > this.policy.maxTotalRetainedCanvasPixels) {
      throw new BrowserPdfError(
        'MEMORY_LIMIT_EXCEEDED',
        'Requested canvas exceeds total browser canvas pixel budget.',
      );
    }

    const existing = this.retainedCanvases.get(incomingSlotId)?.pixels ?? 0;
    let projected = this.retainedPixels - existing + incomingPixels;
    if (projected <= this.policy.maxTotalRetainedCanvasPixels) return;

    // Evict highest priority-number (overscan first, then non-active) & oldest-touched canvases
    const candidates = Array.from(this.retainedCanvases.values())
      .filter((c) => c.slotId !== incomingSlotId && !this.activeTasks.has(c.slotId))
      .sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return a.lastTouchedMs - b.lastTouchedMs;
      });

    for (const victim of candidates) {
      if (projected <= this.policy.maxTotalRetainedCanvasPixels) break;
      this.retainedCanvases.delete(victim.slotId);
      this.retainedPixels = Math.max(0, this.retainedPixels - victim.pixels);
      projected -= victim.pixels;
      victim.canvas.width = 0;
      victim.canvas.height = 0;
      victim.onEvicted?.();
    }
  }

  /**
   * Schedules a prioritized, cancellable direct-to-canvas page render.
   */
  renderPageToCanvas(req: RenderPageRequest): Promise<RenderPageOutcome> {
    if (this.disposed) {
      return Promise.resolve({ status: 'cancelled' });
    }

    this.cancelPageRender(req.slotId);
    const generation = this.bumpSlotGeneration(req.slotId);

    const existingSlot = this.retainedCanvases.get(req.slotId);
    if (existingSlot) {
      existingSlot.priority = req.priority;
      existingSlot.lastTouchedMs = performance.now();
      existingSlot.onEvicted = req.onEvicted;
    }

    return new Promise<RenderPageOutcome>((resolve, reject) => {
      this.pageQueue.push({
        req,
        generation,
        enqueuedAt: performance.now(),
        resolve,
        reject,
      });
      this.pumpQueues();
    });
  }

  private pumpQueues(): void {
    if (this.disposed) return;

    while (
      this.activePageRenderCount < this.policy.maxConcurrentPageRenders &&
      this.pageQueue.length > 0
    ) {
      // Pick lowest priority number (0 = active page first, then 1 = visible, then 2 = overscan)
      this.pageQueue.sort((a, b) => {
        if (a.req.priority !== b.req.priority) return a.req.priority - b.req.priority;
        return a.enqueuedAt - b.enqueuedAt;
      });
      const nextJob = this.pageQueue.shift()!;
      void this.executePageJob(nextJob);
    }

    // Thumbnail renders yield when active page renders saturate concurrency so visible pages finish first
    while (
      this.activeThumbRenderCount < this.policy.maxConcurrentThumbnailRenders &&
      this.activePageRenderCount < this.policy.maxConcurrentPageRenders &&
      this.thumbQueue.length > 0
    ) {
      const thumbJob = this.thumbQueue.shift()!;
      void this.executeThumbJob(thumbJob);
    }
  }

  private async executePageJob(job: QueuedPageJob): Promise<void> {
    const { req, generation } = job;
    if (this.disposed || this.slotGenerations.get(req.slotId) !== generation) {
      this.staleRejections += 1;
      job.resolve({ status: 'cancelled' });
      this.pumpQueues();
      return;
    }

    this.activePageRenderCount += 1;
    const t0 = performance.now();

    try {
      const geom = this.geometries[req.sourceIndex];
      if (!geom) {
        throw new BrowserPdfError('CORRUPT_PDF', `Page ${req.sourceIndex + 1} does not exist.`);
      }

      const totalRotation = combineRotations(geom.intrinsicRotation, req.extraRotation);
      const normCrop = normalizeCropRect(req.crop);
      const uncroppedDims = getViewDimensionsPt(geom.initialCropBox, totalRotation, geom.userUnit);
      const croppedWidthPt = Math.max(1, normCrop.width * uncroppedDims.viewWidthPt);
      const croppedHeightPt = Math.max(1, normCrop.height * uncroppedDims.viewHeightPt);

      const dpr =
        req.devicePixelRatio ??
        (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);

      const backing = computeCanvasBackingStore(
        croppedWidthPt,
        croppedHeightPt,
        req.displayWidthPx,
        req.displayHeightPx,
        dpr,
        this.policy,
      );

      const page = await this.pdfDoc.getPage(req.sourceIndex + 1);
      try {
        if (this.disposed || this.slotGenerations.get(req.slotId) !== generation) {
          this.staleRejections += 1;
          job.resolve({ status: 'cancelled' });
          return;
        }

        this.enforceRetainedPixelBudget(req.slotId, backing.pixelArea);

        const prevEntry = this.retainedCanvases.get(req.slotId);
        if (prevEntry) {
          this.retainedPixels = Math.max(0, this.retainedPixels - prevEntry.pixels);
        }

        req.canvas.width = backing.backingWidthPx;
        req.canvas.height = backing.backingHeightPx;

        this.retainedPixels += backing.pixelArea;
        if (this.retainedPixels > this.peakRetainedPixels) {
          this.peakRetainedPixels = this.retainedPixels;
        }
        this.retainedCanvases.set(req.slotId, {
          slotId: req.slotId,
          canvas: req.canvas,
          pixels: backing.pixelArea,
          priority: req.priority,
          lastTouchedMs: performance.now(),
          onEvicted: req.onEvicted,
        });

        const ctx = req.canvas.getContext('2d', { alpha: false });
        if (!ctx) {
          throw new BrowserPdfError('MEMORY_LIMIT_EXCEEDED', 'Browser 2D canvas context allocation failed.');
        }

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, backing.backingWidthPx, backing.backingHeightPx);

        // Compute viewport scale in PDF.js units (account for userUnit if != 1)
        const baseVp = page.getViewport({ scale: 1, rotation: totalRotation });
        const pdfScale = backing.backingWidthPx / Math.max(1, normCrop.width * baseVp.width);
        const offsetX = -normCrop.x * baseVp.width * pdfScale;
        const offsetY = -normCrop.y * baseVp.height * pdfScale;
        const viewport = page.getViewport({
          scale: pdfScale,
          rotation: totalRotation,
          offsetX,
          offsetY,
        });

        const renderTask = page.render({
          canvasContext: ctx,
          viewport,
          background: '#ffffff',
          ...(this.customCanvasFactory ? { canvasFactory: this.customCanvasFactory } : {}),
        });

        this.activeTasks.set(req.slotId, {
          cancel: () => renderTask.cancel(),
          generation,
        });

        await renderTask.promise;

        if (this.disposed || this.slotGenerations.get(req.slotId) !== generation) {
          this.staleRejections += 1;
          job.resolve({ status: 'cancelled' });
          return;
        }

        this.completedRenders += 1;
        job.resolve({
          status: 'rendered',
          backingWidthPx: backing.backingWidthPx,
          backingHeightPx: backing.backingHeightPx,
          effectiveDpr: backing.effectiveDpr,
          durationMs: +(performance.now() - t0).toFixed(2),
        });
      } catch (err: any) {
        const errName = String(err?.name ?? '');
        if (
          errName === 'RenderingCancelledException' ||
          this.disposed ||
          this.slotGenerations.get(req.slotId) !== generation
        ) {
          job.resolve({ status: 'cancelled' });
          return;
        }
        job.reject(classifyPdfLoadError(err));
      } finally {
        const active = this.activeTasks.get(req.slotId);
        if (active?.generation === generation) {
          this.activeTasks.delete(req.slotId);
        }
        page.cleanup?.();
      }
    } catch (err) {
      if (this.disposed || this.slotGenerations.get(req.slotId) !== generation) {
        job.resolve({ status: 'cancelled' });
      } else {
        job.reject(classifyPdfLoadError(err));
      }
    } finally {
      this.activePageRenderCount = Math.max(0, this.activePageRenderCount - 1);
      this.pumpQueues();
    }
  }

  /**
   * Lazily renders and LRU-caches a low-resolution sidebar thumbnail (blob: URL in browser).
   */
  renderThumbnail(sourceIndex: number, extraRotation = 0, crop?: ViewRect): Promise<string> {
    if (this.disposed) {
      return Promise.reject(new BrowserPdfError('SESSION_DISPOSED', 'PDF session has been disposed.'));
    }
    const geom = this.geometries[sourceIndex];
    if (!geom) {
      return Promise.reject(new BrowserPdfError('CORRUPT_PDF', `Page ${sourceIndex + 1} out of range.`));
    }
    const totalRotation = combineRotations(geom.intrinsicRotation, extraRotation);
    const cropKey = crop
      ? `${crop.x.toFixed(3)},${crop.y.toFixed(3)},${crop.width.toFixed(3)},${crop.height.toFixed(3)}`
      : 'full';
    const cacheKey = `thumb:${sourceIndex}:${totalRotation}:${cropKey}`;

    const hit = this.thumbCache.get(cacheKey);
    if (hit) {
      // Refresh LRU position
      this.thumbCache.delete(cacheKey);
      this.thumbCache.set(cacheKey, hit);
      return Promise.resolve(hit.url);
    }

    const pending = this.thumbInFlight.get(cacheKey);
    if (pending) return pending;

    const promise = new Promise<string>((resolve, reject) => {
      this.thumbQueue.push({
        cacheKey,
        sourceIndex,
        extraRotation,
        crop,
        resolve,
        reject,
      });
      this.pumpQueues();
    });

    this.thumbInFlight.set(cacheKey, promise);
    return promise.finally(() => {
      this.thumbInFlight.delete(cacheKey);
    });
  }

  private storeThumbnailInLru(key: string, entry: { url: string; isObjectUrl: boolean }): void {
    if (this.thumbCache.has(key)) {
      const old = this.thumbCache.get(key)!;
      if (old.isObjectUrl && old.url !== entry.url && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(old.url);
      }
      this.thumbCache.delete(key);
    }

    while (this.thumbCache.size >= this.policy.maxThumbnailCacheEntries) {
      const oldestKey = this.thumbCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.thumbCache.get(oldestKey)!;
      this.thumbCache.delete(oldestKey);
      this.thumbEvictions += 1;
      if (evicted.isObjectUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(evicted.url);
      }
    }

    this.thumbCache.set(key, entry);
  }

  private async executeThumbJob(job: QueuedThumbJob): Promise<void> {
    if (this.disposed) {
      job.reject(new BrowserPdfError('SESSION_DISPOSED', 'Session disposed.'));
      return;
    }

    this.activeThumbRenderCount += 1;
    let scratchCanvas: CanvasLike | null = null;

    try {
      const geom = this.geometries[job.sourceIndex];
      const totalRotation = combineRotations(geom.intrinsicRotation, job.extraRotation);
      const normCrop = normalizeCropRect(job.crop);

      const page = await this.pdfDoc.getPage(job.sourceIndex + 1);
      try {
        const baseVp = page.getViewport({ scale: 1, rotation: totalRotation });
        const croppedVpW = Math.max(1, normCrop.width * baseVp.width);
        const croppedVpH = Math.max(1, normCrop.height * baseVp.height);
        const targetW = this.policy.thumbnailTargetWidthPx;
        const pdfScale = targetW / croppedVpW;
        const targetH = Math.max(1, Math.round(croppedVpH * pdfScale));

        scratchCanvas = this.createScratchCanvasFn(targetW, targetH);
        const ctx = scratchCanvas.getContext('2d', { alpha: false });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, targetW, targetH);

        const viewport = page.getViewport({
          scale: pdfScale,
          rotation: totalRotation,
          offsetX: -normCrop.x * baseVp.width * pdfScale,
          offsetY: -normCrop.y * baseVp.height * pdfScale,
        });

        await page.render({
          canvasContext: ctx,
          viewport,
          background: '#ffffff',
          ...(this.customCanvasFactory ? { canvasFactory: this.customCanvasFactory } : {}),
        }).promise;

        if (this.disposed) {
          job.reject(new BrowserPdfError('SESSION_DISPOSED', 'Session disposed.'));
          return;
        }

        let entry: { url: string; isObjectUrl: boolean };
        if (typeof scratchCanvas.toBlob === 'function' && typeof URL.createObjectURL === 'function') {
          const blob = await new Promise<Blob | null>((res) =>
            scratchCanvas!.toBlob!((b) => res(b), 'image/webp', 0.8),
          );
          if (blob) {
            entry = { url: URL.createObjectURL(blob), isObjectUrl: true };
          } else {
            entry = { url: scratchCanvas.toDataURL?.('image/png') ?? '', isObjectUrl: false };
          }
        } else {
          entry = { url: scratchCanvas.toDataURL?.('image/png') ?? 'blob:synthetic-thumb', isObjectUrl: false };
        }

        this.storeThumbnailInLru(job.cacheKey, entry);
        job.resolve(entry.url);
      } finally {
        page.cleanup?.();
      }
    } catch (err) {
      job.reject(classifyPdfLoadError(err));
    } finally {
      if (scratchCanvas) {
        scratchCanvas.width = 0;
        scratchCanvas.height = 0;
      }
      this.activeThumbRenderCount = Math.max(0, this.activeThumbRenderCount - 1);
      this.pumpQueues();
    }
  }

  /**
   * Deterministically cancels all pending/active renders, releases every retained canvas backing store,
   * revokes all cached thumbnail ObjectURLs, destroys the PDFDocument, and terminates the dedicated Worker.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    for (const queued of this.pageQueue.splice(0)) {
      this.cancelledRenders += 1;
      queued.resolve({ status: 'cancelled' });
    }
    for (const thumb of this.thumbQueue.splice(0)) {
      thumb.reject(new BrowserPdfError('SESSION_DISPOSED', 'Session disposed.'));
    }

    for (const [slotId, active] of this.activeTasks.entries()) {
      this.activeTasks.delete(slotId);
      try {
        active.cancel();
      } catch {
        /* ignore */
      }
    }

    for (const entry of this.retainedCanvases.values()) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    }
    this.retainedCanvases.clear();
    this.retainedPixels = 0;

    for (const thumb of this.thumbCache.values()) {
      if (thumb.isObjectUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(thumb.url);
      }
    }
    this.thumbCache.clear();
    this.metadataCache.clear();

    try {
      await this.pdfDoc?.cleanup?.();
    } catch {
      /* ignore */
    }
    try {
      await this.pdfDoc?.destroy?.();
    } catch {
      /* ignore */
    }
    try {
      await this.loadingTask?.destroy?.();
    } catch {
      /* ignore */
    }
    try {
      this.pdfWorker?.destroy?.();
    } catch {
      /* ignore */
    }
    if (this.rawWorker) {
      this.rawWorker.terminate();
      this.rawWorker = null;
    }
    this.pdfWorker = null;
  }
}
