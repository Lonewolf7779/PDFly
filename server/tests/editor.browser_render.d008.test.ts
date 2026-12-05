/**
 * Directive 008 — Browser-Native Rendering, Virtualized Viewport and Coordinate Correctness.
 *
 * Permanent Golden Corpus regression suite (Stage L items 1–25).
 *
 * Client modules (client/src/pdf/*) are loaded through non-literal dynamic imports so the server
 * TypeScript project (which has no DOM lib) does not type-check browser-only sources, while Vitest
 * still executes the exact production client code.
 *
 * Browser rendering is exercised headlessly with the real pdfjs-dist@4.10.38 parser/renderer and a
 * deterministic recording 2D canvas context. @napi-rs/canvas is NEVER used to paint raster images
 * here (that native path is the BUG-ED-001 crash on Windows).
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import request from 'supertest';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts, degrees } from 'pdf-lib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { documentExecutionService } from '../src/execution';
import { applyEdits } from '../src/services/editor.service';
import { encryptPdfDocument } from '../src/services/pdf-encrypt';
import * as serverCoords from '../src/services/pdf-coordinates';

const app = createApp();
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PDFJS_ROOT = path.join(REPO_ROOT, 'node_modules', 'pdfjs-dist');
const CMAP_DIR = path.join(PDFJS_ROOT, 'cmaps') + path.sep;
const FONT_DIR = path.join(PDFJS_ROOT, 'standard_fonts') + path.sep;

let engineMod: any;
let clientCoords: any;
let limitsMod: any;
let pdfjs: any;

// ---------------------------------------------------------------------------
// Deterministic recording canvas (no native rasterization)
// ---------------------------------------------------------------------------
type RecordingCanvas = {
  width: number;
  height: number;
  log: string[];
  getContext: (id: '2d', opts?: unknown) => any;
  toDataURL: () => string;
};

const tempCanvasLog: string[] = [];

function mulMatrix(m: number[], t: number[]): number[] {
  return [
    m[0] * t[0] + m[2] * t[1],
    m[1] * t[0] + m[3] * t[1],
    m[0] * t[2] + m[2] * t[3],
    m[1] * t[2] + m[3] * t[3],
    m[0] * t[4] + m[2] * t[5] + m[4],
    m[1] * t[4] + m[3] * t[5] + m[5],
  ];
}

function createRecordingCanvas(width: number, height: number, log: string[] = []): RecordingCanvas {
  let m = [1, 0, 0, 1, 0, 0];
  const stack: number[][] = [];
  const state: Record<string, unknown> = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    font: '10px sans-serif',
    filter: 'none',
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    textAlign: 'start',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
    lineDashOffset: 0,
    direction: 'ltr',
    letterSpacing: '0px',
    shadowBlur: 0,
    shadowColor: 'rgba(0,0,0,0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
  };
  const imageData = (w: number, h: number) => ({
    width: Math.max(1, Math.floor(w)),
    height: Math.max(1, Math.floor(h)),
    data: new Uint8ClampedArray(Math.max(4, Math.floor(w) * Math.floor(h) * 4)),
  });
  const canvas: RecordingCanvas = {
    width,
    height,
    log,
    getContext: () => ctx,
    toDataURL: () => 'data:image/png;base64,TU9DSw==',
  };
  const handlers: Record<string, (...args: any[]) => unknown> = {
    save: () => {
      stack.push([...m]);
    },
    restore: () => {
      m = stack.pop() ?? m;
    },
    transform: (a, b, c, d, e, f) => {
      m = mulMatrix(m, [a, b, c, d, e, f]);
    },
    setTransform: (a, b, c, d, e, f) => {
      if (a && typeof a === 'object') m = [a.a, a.b, a.c, a.d, a.e, a.f];
      else if (a === undefined) m = [1, 0, 0, 1, 0, 0];
      else m = [a, b, c, d, e, f];
    },
    resetTransform: () => {
      m = [1, 0, 0, 1, 0, 0];
    },
    translate: (x, y) => {
      m = mulMatrix(m, [1, 0, 0, 1, x, y]);
    },
    scale: (x, y) => {
      m = mulMatrix(m, [x, 0, 0, y, 0, 0]);
    },
    rotate: (r) => {
      const c = Math.cos(r);
      const s = Math.sin(r);
      m = mulMatrix(m, [c, s, -s, c, 0, 0]);
    },
    getTransform: () => new (globalThis as any).DOMMatrix(m),
    createImageData: (w, h) => (w && typeof w === 'object' ? imageData(w.width, w.height) : imageData(w, h)),
    getImageData: (_x, _y, w, h) => imageData(w, h),
    measureText: (t) => {
      const w = String(t ?? '').length * 5;
      return {
        width: w,
        actualBoundingBoxAscent: 8,
        actualBoundingBoxDescent: 2,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: w,
        fontBoundingBoxAscent: 8,
        fontBoundingBoxDescent: 2,
      };
    },
    createPattern: () => ({ setTransform: () => undefined }),
    createLinearGradient: () => ({ addColorStop: () => undefined }),
    createRadialGradient: () => ({ addColorStop: () => undefined }),
    getLineDash: () => [],
    isPointInPath: () => false,
    isPointInStroke: () => false,
  };
  const ctx: any = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'canvas') return canvas;
        if (typeof prop !== 'string' || prop === 'then') return undefined;
        if (prop in handlers) {
          return (...args: any[]) => {
            log.push(prop);
            return handlers[prop](...args);
          };
        }
        if (prop in state) return state[prop];
        return (..._args: any[]) => {
          log.push(prop);
          return undefined;
        };
      },
      set(_t, prop, value) {
        state[String(prop)] = value;
        return true;
      },
    },
  );
  return canvas;
}

class RecordingCanvasFactory {
  create(width: number, height: number) {
    const canvas = createRecordingCanvas(width, height, tempCanvasLog);
    return { canvas, context: canvas.getContext('2d') };
  }
  reset(entry: { canvas: RecordingCanvas }, width: number, height: number) {
    entry.canvas.width = width;
    entry.canvas.height = height;
  }
  destroy(entry: { canvas: RecordingCanvas | null; context: unknown }) {
    if (entry.canvas) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    }
    entry.canvas = null;
    entry.context = null;
  }
}

async function openSession(
  bytes: Uint8Array | Buffer,
  policy?: Record<string, unknown>,
  extraOptions: Record<string, unknown> = {},
) {
  return engineMod.BrowserPdfSession.open(new Uint8Array(bytes), {
    pdfjsModule: pdfjs,
    disableWorkerForTestsOnly: true,
    cMapUrl: CMAP_DIR,
    standardFontDataUrl: FONT_DIR,
    CanvasFactory: RecordingCanvasFactory,
    createScratchCanvas: (w: number, h: number) => createRecordingCanvas(w, h),
    policy,
    ...extraOptions,
  });
}

// ---------------------------------------------------------------------------
// Synthetic fixtures
// ---------------------------------------------------------------------------
async function makeVectorPdf(pages = 1, size: [number, number] = [595, 842]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i += 1) {
    const p = doc.addPage(size);
    p.drawText(`F01 Ordinary Vector Page ${i + 1}`, { x: 60, y: size[1] - 90, size: 16, font });
    p.drawRectangle({ x: 60, y: 200, width: 200, height: 120, borderWidth: 2 });
  }
  return Buffer.from(await doc.save());
}

async function makePng(width: number, height: number, alpha = false): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: alpha ? 4 : 3,
      background: alpha ? { r: 30, g: 120, b: 200, alpha: 0.45 } : { r: 210, g: 200, b: 180 },
    },
  })
    .png()
    .toBuffer();
}

async function makeRasterPdf(kind: 'f10' | 'f19' | 'transparent' | 'multi' | 'rotated-scan' | 'large'): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  if (kind === 'f10') {
    const img = await doc.embedPng(await makePng(96, 64));
    const p = doc.addPage([400, 300]);
    p.drawImage(img, { x: 40, y: 180, width: 96, height: 64 });
    p.drawText('Figure 1: Embedded Diagram', { x: 40, y: 150, size: 12, font });
  } else if (kind === 'f19') {
    const img = await doc.embedPng(await makePng(400, 300));
    doc.addPage([400, 300]).drawImage(img, { x: 0, y: 0, width: 400, height: 300 });
  } else if (kind === 'transparent') {
    const img = await doc.embedPng(await makePng(120, 80, true));
    const p = doc.addPage([400, 300]);
    p.drawText('Behind transparency', { x: 40, y: 140, size: 14, font });
    p.drawImage(img, { x: 30, y: 120, width: 180, height: 90 });
  } else if (kind === 'multi') {
    const a = await doc.embedPng(await makePng(64, 64));
    const b = await doc.embedPng(await makePng(48, 96, true));
    const c = await doc.embedPng(await makePng(128, 40));
    const p = doc.addPage([500, 400]);
    p.drawImage(a, { x: 20, y: 300, width: 64, height: 64 });
    p.drawImage(b, { x: 120, y: 260, width: 48, height: 96 });
    p.drawImage(c, { x: 220, y: 320, width: 128, height: 40 });
  } else if (kind === 'rotated-scan') {
    const img = await doc.embedPng(await makePng(300, 400));
    const p = doc.addPage([300, 400]);
    p.setRotation(degrees(90));
    p.drawImage(img, { x: 0, y: 0, width: 300, height: 400 });
  } else {
    const img = await doc.embedPng(await makePng(2400, 3000));
    doc.addPage([612, 792]).drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
  }
  return Buffer.from(await doc.save());
}

async function buildSignedPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  page.drawText('Executed Agreement', { x: 72, y: 760, size: 15, font });
  const sigRef = doc.context.register(
    doc.context.obj({
      Type: 'Sig',
      Filter: 'Adobe.PPKLite',
      SubFilter: 'adbe.pkcs7.detached',
      ByteRange: [0, 140, 420, 560],
      Contents: PDFHexString.of('3082010A0282010100AABBCCDDEEFF'),
      Reason: PDFString.of('Synthetic signature'),
    }),
  );
  const widget = doc.context.register(
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      T: PDFString.of('Sig1'),
      V: sigRef,
      Rect: [72, 660, 260, 710],
      P: page.ref,
    }),
  );
  page.node.set(PDFName.of('Annots'), doc.context.obj([widget]));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [widget], SigFlags: 3 }));
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

function asUpload(buffer: Buffer, originalname = 'fixture.pdf') {
  return { originalname, buffer, mimetype: 'application/pdf' };
}

async function locateTextInView(pdfBytes: Buffer, needle: string): Promise<{ u: number; v: number; rotation: number }> {
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
    standardFontDataUrl: FONT_DIR,
  }).promise;
  try {
    const page = await doc.getPage(1);
    const tc = await page.getTextContent();
    const item = tc.items.find((it: any) => typeof it.str === 'string' && it.str.includes(needle));
    if (!item) throw new Error(`Text "${needle}" not found in output`);
    const vp = page.getViewport({ scale: 1 });
    const [vx, vy] = vp.convertToViewportPoint(item.transform[4], item.transform[5]);
    return { u: vx / vp.width, v: vy / vp.height, rotation: page.rotate };
  } finally {
    await doc.destroy();
  }
}

async function registerUser(label: string) {
  const email = `d008-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.test`;
  const res = await request(app).post('/api/auth/register').send({ email, password: 'SynthUserPass!2026' });
  expect(res.status).toBe(201);
  return { token: res.body.token as string };
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
describe('Directive 008: browser-native rendering, virtualized viewport & coordinate correctness', () => {
  const origLegacy = config.enableLegacyEditRender;
  const origRequireAuth = config.requireAuthForJobs;
  const origQuota = config.freeMonthlyJobQuota;

  beforeAll(async () => {
    pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const enginePath = '../../client/src/pdf/browserPdfEngine';
    const coordsPath = '../../client/src/pdf/coordinates';
    const limitsPath = '../../client/src/pdf/limits';
    engineMod = await import(/* @vite-ignore */ enginePath);
    clientCoords = await import(/* @vite-ignore */ coordsPath);
    limitsMod = await import(/* @vite-ignore */ limitsPath);
  });

  afterEach(() => {
    (config as { enableLegacyEditRender: boolean }).enableLegacyEditRender = origLegacy;
    (config as { requireAuthForJobs: boolean }).requireAuthForJobs = origRequireAuth;
    (config as { freeMonthlyJobQuota: number }).freeMonthlyJobQuota = origQuota;
  });

  afterAll(async () => {
    await documentExecutionService.close();
  });

  // 1. Ordinary vector PDFs
  it('1. renders ordinary vector PDFs (F01) directly to a canvas via PDF.js without base64 transport', async () => {
    const session = await openSession(await makeVectorPdf(1));
    try {
      const canvas = createRecordingCanvas(1, 1);
      const out = await session.renderPageToCanvas({
        slotId: 'p1',
        sourceIndex: 0,
        canvas,
        displayWidthPx: 680,
        displayHeightPx: 962,
        devicePixelRatio: 1,
        priority: 0,
      });
      expect(out.status).toBe('rendered');
      expect(canvas.width).toBe(680);
      expect(canvas.height).toBe(962);
      expect(canvas.log).toContain('fillRect'); // white background
      expect(canvas.log.some((op) => op === 'fill' || op === 'fillText' || op === 'stroke')).toBe(true);
      const meta = await session.extractPageMetadata(0, 'p1');
      expect(meta.textBlocks.map((b: any) => b.text).join(' ')).toContain('F01 Ordinary Vector Page 1');
    } finally {
      await session.dispose();
    }
  });

  // 2. Embedded raster images (F10, transparent, multi-image, large)
  it('2. renders embedded raster images (F10, transparent, multiple images, large 7.2 MP raster) without native server rendering', async () => {
    for (const kind of ['f10', 'transparent', 'multi', 'large'] as const) {
      const session = await openSession(await makeRasterPdf(kind));
      try {
        const canvas = createRecordingCanvas(1, 1);
        const out = await session.renderPageToCanvas({
          slotId: `${kind}-p1`,
          sourceIndex: 0,
          canvas,
          displayWidthPx: 600,
          displayHeightPx: kind === 'large' ? 776 : kind === 'multi' ? 480 : 450,
          devicePixelRatio: 1,
          priority: 0,
        });
        expect(out.status, kind).toBe('rendered');
        const imageOps = canvas.log.filter((op) => op === 'drawImage' || op === 'putImageData').length;
        expect(imageOps, `${kind} image paint operations`).toBeGreaterThanOrEqual(kind === 'multi' ? 3 : 1);
      } finally {
        await session.dispose();
      }
    }
  }, 60_000);

  // 3. Scanned PDFs (F19 + rotated scan)
  it('3. renders scanned raster-only PDFs (F19) and rotated scanned pages with correct swapped view dimensions', async () => {
    const f19 = await openSession(await makeRasterPdf('f19'));
    try {
      const canvas = createRecordingCanvas(1, 1);
      const out = await f19.renderPageToCanvas({
        slotId: 's1', sourceIndex: 0, canvas, displayWidthPx: 400, displayHeightPx: 300, devicePixelRatio: 1, priority: 0,
      });
      expect(out.status).toBe('rendered');
      expect(canvas.log).toContain('drawImage');
      expect((await f19.extractPageMetadata(0, 's1')).textBlocks.length).toBe(0);
    } finally {
      await f19.dispose();
    }

    const rot = await openSession(await makeRasterPdf('rotated-scan'));
    try {
      expect(rot.geometries[0].intrinsicRotation).toBe(90);
      expect(rot.geometries[0].baseViewWidthPt).toBe(400);
      expect(rot.geometries[0].baseViewHeightPt).toBe(300);
      const canvas = createRecordingCanvas(1, 1);
      const out = await rot.renderPageToCanvas({
        slotId: 'r1', sourceIndex: 0, canvas, displayWidthPx: 400, displayHeightPx: 300, devicePixelRatio: 1, priority: 0,
      });
      expect(out.status).toBe('rendered');
      expect(canvas.log).toContain('drawImage');
    } finally {
      await rot.dispose();
    }
  });

  // 4. No server-render invocation during normal rendering + legacy containment
  it('4. normal editor rendering makes zero /api/edit/render calls (static + runtime) and legacy route is contained (410 / 422)', async () => {
    const clientFiles = listFiles(path.join(REPO_ROOT, 'client', 'src'));
    const offenders = clientFiles.filter((f) => fs.readFileSync(f, 'utf8').includes('/api/edit/render'));
    expect(offenders).toEqual([]);
    const editorSrc = fs.readFileSync(path.join(REPO_ROOT, 'client', 'src', 'components', 'PdfEditor.tsx'), 'utf8');
    expect(editorSrc).toContain('BrowserPdfSession.open(file)');
    expect(editorSrc).not.toMatch(/renderEditorDocument|renderEditorPages|blankPageImage/);

    // Runtime: rendering + thumbnails + metadata issue zero network requests
    const originalFetch = globalThis.fetch;
    const fetched: string[] = [];
    globalThis.fetch = (async (input: any) => {
      fetched.push(String(input?.url ?? input));
      throw new Error('network disabled in test');
    }) as typeof fetch;
    try {
      const session = await openSession(await makeRasterPdf('f10'));
      try {
        await session.renderPageToCanvas({
          slotId: 'n1', sourceIndex: 0, canvas: createRecordingCanvas(1, 1),
          displayWidthPx: 400, displayHeightPx: 300, devicePixelRatio: 1, priority: 0,
        });
        await session.renderThumbnail(0);
        await session.extractPageMetadata(0, 'n1');
      } finally {
        await session.dispose();
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(fetched).toEqual([]);

    // Legacy route: raster PDFs blocked deterministically before native canvas (no 500 worker crash)
    (config as { enableLegacyEditRender: boolean }).enableLegacyEditRender = true;
    const rasterRes = await request(app).post('/api/edit/render').attach('file', await makeRasterPdf('f10'), 'f10.pdf');
    expect(rasterRes.status).toBe(422);
    expect(rasterRes.body.code).toBe('LEGACY_RENDER_RASTER_BLOCKED');

    // Production posture: retired
    (config as { enableLegacyEditRender: boolean }).enableLegacyEditRender = false;
    const retired = await request(app).post('/api/edit/render').attach('file', await makeVectorPdf(1), 'v.pdf');
    expect(retired.status).toBe(410);
    expect(retired.body.code).toBe('LEGACY_RENDER_RETIRED');
  });

  // 5. Worker initialization & disposal
  it('5. fails closed with WORKER_INIT_FAILED when no dedicated worker is available and disposes an active worker cleanly', async () => {
    const src = new Uint8Array(await makeVectorPdf(1));
    await expect(
      engineMod.BrowserPdfSession.open(src, { pdfjsModule: pdfjs, disableWorkerForTestsOnly: false }),
    ).rejects.toMatchObject({ code: 'WORKER_INIT_FAILED' });

    let terminateCalls = 0;
    let workerDestroyCalls = 0;
    const stubPdfjs = Object.assign({}, pdfjs, {
      PDFWorker: class {
        destroy() {
          workerDestroyCalls += 1;
        }
      },
    });
    const session = await openSession(src, undefined, {
      pdfjsModule: stubPdfjs,
      workerFactoryForTestsOnly: () => ({
        terminate: () => {
          terminateCalls += 1;
        },
      }),
    });
    expect(session.getTelemetry().workerActive).toBe(true);
    await session.dispose();
    const t = session.getTelemetry();
    expect(t.isDisposed).toBe(true);
    expect(t.workerActive).toBe(false);
    expect(terminateCalls).toBe(1);
    expect(workerDestroyCalls).toBe(1);
    await session.dispose(); // idempotent
    expect(terminateCalls).toBe(1);
    expect(workerDestroyCalls).toBe(1);
  });

  // 6. Corrupted / unsupported document rejection
  it('6. rejects corrupted, empty, non-PDF, encrypted, oversized-page, over-page-limit and oversized-byte documents with typed errors', async () => {
    await expect(openSession(new Uint8Array(0))).rejects.toMatchObject({ code: 'EMPTY_PDF' });
    await expect(openSession(Buffer.from('PK\u0003\u0004 definitely not a pdf'))).rejects.toMatchObject({ code: 'INVALID_PDF' });
    await expect(openSession(Buffer.from('%PDF-1.7\n%garbage without xref or objects\n'))).rejects.toMatchObject({
      code: expect.stringMatching(/CORRUPT_PDF|EMPTY_PDF/),
    });

    const enc: any = await encryptPdfDocument(await makeVectorPdf(1), { userPassword: 'Secret!2026' } as any);
    const encBuf: Buffer = Buffer.isBuffer(enc) ? enc : (enc?.data ?? enc?.buffer ?? enc);
    await expect(openSession(encBuf)).rejects.toMatchObject({ code: 'PASSWORD_REQUIRED' });

    const huge = await PDFDocument.create();
    huge.addPage([6000, 600]);
    await expect(openSession(Buffer.from(await huge.save()))).rejects.toMatchObject({ code: 'PAGE_DIMENSIONS_EXCEEDED' });

    await expect(openSession(await makeVectorPdf(3), { maxBrowserPages: 2 })).rejects.toMatchObject({ code: 'TOO_MANY_PAGES' });
    await expect(openSession(await makeVectorPdf(1), { maxDocumentBytes: 64 })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
  });

  // 7. Cancellation during rapid scrolling
  it('7. cancels obsolete renders during rapid scrolling and releases offscreen backing stores', async () => {
    const session = await openSession(await makeVectorPdf(10), { maxConcurrentPageRenders: 1 });
    try {
      const canvases = Array.from({ length: 10 }, () => createRecordingCanvas(1, 1));
      const results = canvases.map((canvas, i) =>
        session.renderPageToCanvas({
          slotId: `pg-${i}`, sourceIndex: i, canvas, displayWidthPx: 340, displayHeightPx: 481, devicePixelRatio: 1, priority: 1,
        }),
      );
      // Simulate the user scrolling past pages 0..7 before they render
      for (let i = 0; i < 8; i += 1) session.releaseCanvasSlot(`pg-${i}`);
      const outcomes = await Promise.all(results);
      expect(outcomes.slice(8).every((o: any) => o.status === 'rendered')).toBe(true);
      expect(outcomes.slice(1, 8).every((o: any) => o.status === 'cancelled')).toBe(true);
      const t = session.getTelemetry();
      expect(t.cancelledPageRenders).toBeGreaterThanOrEqual(7);
      expect(t.retainedCanvasCount).toBe(2);
      for (let i = 0; i < 8; i += 1) expect(canvases[i].width === 0 || canvases[i].width === 1).toBe(true);
    } finally {
      await session.dispose();
    }
  });

  // 8 & 9. Rapid zoom cancellation + stale result rejection
  it('8 & 9. rapid zoom changes cancel superseded renders and stale frames never overwrite the latest zoom level', async () => {
    const session = await openSession(await makeVectorPdf(1));
    try {
      const canvas = createRecordingCanvas(1, 1);
      const widths = [400, 520, 640, 760, 880];
      const pending = widths.map((w) =>
        session.renderPageToCanvas({
          slotId: 'zoom', sourceIndex: 0, canvas, displayWidthPx: w, displayHeightPx: Math.round(w * 1.414),
          devicePixelRatio: 1, priority: 0,
        }),
      );
      const outcomes = await Promise.all(pending);
      expect(outcomes[outcomes.length - 1].status).toBe('rendered');
      expect(outcomes.slice(0, -1).every((o: any) => o.status === 'cancelled')).toBe(true);
      expect(canvas.width).toBe(880);
      const t = session.getTelemetry();
      expect(t.completedPageRenders).toBe(1);
      expect(t.cancelledPageRenders + t.staleRejectedCount).toBeGreaterThanOrEqual(4);
    } finally {
      await session.dispose();
    }
  });

  // 10. Bounded canvas allocation
  it('10. bounds single-canvas dimensions/area and evicts lowest-priority canvases to respect the total retained pixel budget', async () => {
    const policy = limitsMod.DEFAULT_BROWSER_RENDER_POLICY;
    const capped = clientCoords.computeCanvasBackingStore(6000, 6000, 6000, 6000, 3, policy);
    expect(capped.backingWidthPx).toBeLessThanOrEqual(policy.maxCanvasDimensionPx);
    expect(capped.pixelArea).toBeLessThanOrEqual(policy.maxSingleCanvasPixels);

    const session = await openSession(await makeVectorPdf(4), { maxTotalRetainedCanvasPixels: 1_000_000 });
    try {
      const evicted: string[] = [];
      const canvases = Array.from({ length: 4 }, () => createRecordingCanvas(1, 1));
      for (let i = 0; i < 4; i += 1) {
        const o = await session.renderPageToCanvas({
          slotId: `b${i}`, sourceIndex: i, canvas: canvases[i], displayWidthPx: 500, displayHeightPx: 707,
          devicePixelRatio: 1, priority: 2, onEvicted: () => evicted.push(`b${i}`),
        });
        expect(o.status).toBe('rendered');
      }
      const t = session.getTelemetry();
      expect(t.retainedCanvasPixels).toBeLessThanOrEqual(1_000_000);
      expect(t.peakRetainedCanvasPixels).toBeLessThanOrEqual(1_000_000);
      expect(evicted.length).toBeGreaterThanOrEqual(2);
      expect(canvases[0].width).toBe(0);
    } finally {
      await session.dispose();
    }
  });

  // 11. Thumbnail cache eviction
  it('11. keeps the lazy thumbnail cache bounded with LRU eviction', async () => {
    const session = await openSession(await makeVectorPdf(6), { maxThumbnailCacheEntries: 3 });
    try {
      for (let i = 0; i < 6; i += 1) {
        expect(typeof (await session.renderThumbnail(i))).toBe('string');
      }
      const t = session.getTelemetry();
      expect(t.thumbnailCacheSize).toBe(3);
      expect(t.thumbnailEvictions).toBe(3);
    } finally {
      await session.dispose();
    }
  });

  // 12. Visible-page prioritization
  it('12. renders the active page first, then visible pages, then overscan', async () => {
    const session = await openSession(await makeVectorPdf(4), { maxConcurrentPageRenders: 1 });
    try {
      const order: string[] = [];
      const mk = (slot: string, idx: number, priority: 0 | 1 | 2) =>
        session
          .renderPageToCanvas({
            slotId: slot, sourceIndex: idx, canvas: createRecordingCanvas(1, 1),
            displayWidthPx: 300, displayHeightPx: 424, devicePixelRatio: 1, priority,
          })
          .then((o: any) => {
            if (o.status === 'rendered') order.push(slot);
          });
      await Promise.all([mk('first-overscan', 0, 2), mk('overscan', 1, 2), mk('visible', 2, 1), mk('active', 3, 0)]);
      // first job starts immediately (queue empty); remaining queue drains by priority 0 > 1 > 2
      expect(order).toEqual(['first-overscan', 'active', 'visible', 'overscan']);
    } finally {
      await session.dispose();
    }
  });

  // 13. Coordinate round-trip accuracy + client/server parity + PDF.js parity
  it('13. coordinate transforms round-trip < 1e-9, client and server engines are identical, and match PDF.js viewports', async () => {
    const box = { x: 60, y: 80, width: 480, height: 640 };
    for (const rot of [0, 90, 180, 270] as const) {
      for (let i = 0; i < 200; i += 1) {
        const u = ((i * 37) % 101) / 100;
        const v = ((i * 53) % 97) / 96;
        const pC = clientCoords.viewNormalizedToPdfPoint(u, v, box, rot);
        const pS = serverCoords.viewNormalizedToPdfPoint(u, v, box, rot);
        expect(pC).toEqual(pS);
        const back = clientCoords.pdfPointToViewNormalized(pC.x, pC.y, box, rot);
        expect(Math.abs(back.x - u)).toBeLessThan(1e-9);
        expect(Math.abs(back.y - v)).toBeLessThan(1e-9);
      }
    }

    const doc = await PDFDocument.create();
    const p = doc.addPage([600, 800]);
    p.setCropBox(60, 80, 480, 640);
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(await doc.save()), verbosity: 0 }).promise;
    try {
      const page = await pdf.getPage(1);
      const active = clientCoords.pdfViewArrayToBox(page.view);
      for (const rot of [0, 90, 180, 270] as const) {
        const vp = page.getViewport({ scale: 1, rotation: rot });
        for (const [x, y] of [[60, 80], [540, 720], [123.4, 456.7], [300, 400]]) {
          const [vx, vy] = vp.convertToViewportPoint(x, y);
          const ours = clientCoords.pdfPointToViewNormalized(x, y, active, rot);
          expect(Math.abs(ours.x - vx / vp.width)).toBeLessThan(1e-9);
          expect(Math.abs(ours.y - vy / vp.height)).toBeLessThan(1e-9);
        }
      }
    } finally {
      await pdf.destroy();
    }
  });

  // 14. Overlay placement at all four rotations (export verified independently by PDF.js)
  it('14. places exported overlays at the intended view position at /Rotate 0, 90, 180 and 270 (BUG-ED-002)', async () => {
    for (const rot of [0, 90, 180, 270]) {
      const doc = await PDFDocument.create();
      doc.addPage([595, 842]).setRotation(degrees(rot));
      const src = Buffer.from(await doc.save());
      const mark = `ROT${rot}MARK`;
      const out = await applyEdits(asUpload(src), {
        pages: [{ id: 'p0', source: 0 }],
        annotations: [{ type: 'text', pageId: 'p0', x: 0.25, y: 0.3, text: mark, color: '#111827', fontSize: 12, font: 'helvetica' } as any],
      });
      const loc = await locateTextInView(out.data, mark);
      expect(loc.rotation).toBe(rot);
      expect(Math.abs(loc.u - 0.25), `rot ${rot} u`).toBeLessThan(0.015);
      expect(Math.abs(loc.v - 0.3), `rot ${rot} v`).toBeLessThan(0.015);
    }

    // Intrinsic /Rotate 90 + editor rotation 90 => total 180 preview/export agreement
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]).setRotation(degrees(90));
    const out = await applyEdits(asUpload(Buffer.from(await doc.save())), {
      pages: [{ id: 'p0', source: 0, rotation: 90 }],
      annotations: [{ type: 'text', pageId: 'p0', x: 0.6, y: 0.7, text: 'COMBO180', color: '#111827', fontSize: 12, font: 'helvetica' } as any],
    });
    const loc = await locateTextInView(out.data, 'COMBO180');
    expect(loc.rotation).toBe(180);
    expect(Math.abs(loc.u - 0.6)).toBeLessThan(0.015);
    expect(Math.abs(loc.v - 0.7)).toBeLessThan(0.015);
  }, 30_000);

  // 15 & 16. Non-zero MediaBox and CropBox origins
  it('15 & 16. exports overlays correctly on non-zero MediaBox origins and non-zero CropBox origins (incl. rotated)', async () => {
    const cases: Array<{ label: string; build: (d: PDFDocument) => void }> = [
      { label: 'mediabox', build: (d) => { const p = d.addPage([595, 842]); p.setMediaBox(50, 100, 500, 700); p.setCropBox(50, 100, 500, 700); } },
      { label: 'cropbox', build: (d) => { const p = d.addPage([600, 800]); p.setCropBox(60, 80, 480, 640); } },
      { label: 'cropbox-rot270', build: (d) => { const p = d.addPage([600, 800]); p.setCropBox(60, 80, 480, 640); p.setRotation(degrees(270)); } },
    ];
    for (const c of cases) {
      const doc = await PDFDocument.create();
      c.build(doc);
      const mark = `ORIGIN_${c.label.toUpperCase().replace(/-/g, '_')}`;
      const out = await applyEdits(asUpload(Buffer.from(await doc.save())), {
        pages: [{ id: 'p0', source: 0 }],
        annotations: [{ type: 'text', pageId: 'p0', x: 0.1, y: 0.2, text: mark, color: '#111827', fontSize: 11, font: 'helvetica' } as any],
      });
      const loc = await locateTextInView(out.data, mark);
      expect(Math.abs(loc.u - 0.1), `${c.label} u`).toBeLessThan(0.015);
      expect(Math.abs(loc.v - 0.2), `${c.label} v`).toBeLessThan(0.015);
    }
  });

  // 17. Nested crop correctness
  it('17. nested crops compose exactly (crop-then-crop equals one composed crop) at 0° and 90° (BUG-ED-004)', async () => {
    const outer = { x: 0.1, y: 0.1, width: 0.8, height: 0.8 };
    const inner = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
    for (const rot of [0, 90]) {
      const doc = await PDFDocument.create();
      doc.addPage([600, 800]).setCropBox(60, 80, 480, 640);
      const src = Buffer.from(await doc.save());

      const step1 = await applyEdits(asUpload(src), { pages: [{ id: 'p0', source: 0, crop: outer, rotation: rot }] });
      const step2 = await applyEdits(asUpload(step1.data), { pages: [{ id: 'p0', source: 0, crop: inner }] });
      const composed = clientCoords.composeViewCrops(outer, inner);
      const single = await applyEdits(asUpload(src), { pages: [{ id: 'p0', source: 0, crop: composed, rotation: rot }] });

      const a = (await PDFDocument.load(step2.data)).getPage(0).getCropBox();
      const b = (await PDFDocument.load(single.data)).getPage(0).getCropBox();
      const expected = clientCoords.viewNormalizedRectToPdfBox(composed, { x: 60, y: 80, width: 480, height: 640 }, rot);
      for (const k of ['x', 'y', 'width', 'height'] as const) {
        expect(Math.abs(a[k] - b[k]), `rot ${rot} ${k}`).toBeLessThan(1e-3);
        expect(Math.abs(b[k] - expected[k]), `rot ${rot} expected ${k}`).toBeLessThan(1e-3);
      }
    }

    // UserUnit + non-orthogonal rotation are rejected rather than misplaced
    expect(() => clientCoords.validateUserUnit(0)).toThrow();
    expect(() => clientCoords.validateUserUnit(1000)).toThrow();
    expect(clientCoords.getViewDimensionsPt({ x: 0, y: 0, width: 100, height: 50 }, 0, 2).viewWidthPt).toBe(200);
    expect(() => clientCoords.parseSupportedRotation(45)).toThrow(/non-orthogonal/);
    const d = await PDFDocument.create();
    d.addPage([300, 300]);
    await expect(
      applyEdits(asUpload(Buffer.from(await d.save())), { pages: [{ id: 'p0', source: 0, rotation: 45 }] }),
    ).rejects.toMatchObject({ status: 422, code: 'UNSUPPORTED_COORDINATE_SPACE' });
  });

  // 18. High-DPI overlay alignment
  it('18. scales canvas backing stores for DPR 1/2/3 (capped) while overlay coordinates stay DPR-independent', async () => {
    const session = await openSession(await makeVectorPdf(1));
    try {
      for (const [dpr, expectedScale] of [[1, 1], [2, 2], [3, 2]] as const) {
        const canvas = createRecordingCanvas(1, 1);
        const o = await session.renderPageToCanvas({
          slotId: `dpr${dpr}`, sourceIndex: 0, canvas, displayWidthPx: 500, displayHeightPx: 707, devicePixelRatio: dpr, priority: 0,
        });
        expect(o.status).toBe('rendered');
        expect(canvas.width).toBe(500 * expectedScale);
        expect(canvas.height).toBe(707 * expectedScale);
        expect(o.effectiveDpr).toBeCloseTo(expectedScale, 2);
        session.releaseCanvasSlot(`dpr${dpr}`);
      }
    } finally {
      await session.dispose();
    }
    // Same CSS point maps to the same normalized/PDF point regardless of DPR or responsive width
    const narrow = clientCoords.computeResponsiveDisplayDimensions(595, 842, 1, 390);
    const wide = clientCoords.computeResponsiveDisplayDimensions(595, 842, 1, 1440);
    const nA = clientCoords.cssPointToViewNormalized(narrow.displayWidthPx * 0.3, narrow.displayHeightPx * 0.6, narrow.displayWidthPx, narrow.displayHeightPx);
    const nB = clientCoords.cssPointToViewNormalized(wide.displayWidthPx * 0.3, wide.displayHeightPx * 0.6, wide.displayWidthPx, wide.displayHeightPx);
    expect(nA.x).toBeCloseTo(nB.x, 9);
    expect(nA.y).toBeCloseTo(nB.y, 9);
    expect(narrow.displayWidthPx).toBeLessThan(wide.displayWidthPx);
  });

  // 19. Signed-document modification rejection
  it('19. still rejects modification of signed documents (409) after the rendering migration', async () => {
    await expect(
      applyEdits(asUpload(await buildSignedPdf()), {
        pages: [{ id: 'p0', source: 0 }],
        annotations: [{ type: 'rect', pageId: 'p0', x: 0.1, y: 0.1, width: 0.2, height: 0.1, color: '#000000', widthPt: 1 } as any],
      }),
    ).rejects.toMatchObject({ status: 409, code: 'SIGNED_PDF_EDITING_UNSUPPORTED' });
  });

  // 20. Interactive form preservation
  it('20. preserves interactive AcroForm fields and values during unrelated overlay edits', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([595, 842]);
    const form = doc.getForm();
    const tf = form.createTextField('applicant.name');
    tf.setText('Priya Sharma');
    tf.addToPage(page, { x: 80, y: 720, width: 220, height: 24 });
    const cb = form.createCheckBox('consent');
    cb.check();
    cb.addToPage(page, { x: 80, y: 680, width: 16, height: 16 });
    const out = await applyEdits(asUpload(Buffer.from(await doc.save())), {
      pages: [{ id: 'p0', source: 0 }],
      annotations: [{ type: 'highlight', pageId: 'p0', x: 0.1, y: 0.5, width: 0.3, height: 0.03, color: '#facc15' } as any],
    });
    const reloaded = (await PDFDocument.load(out.data)).getForm();
    expect(reloaded.getFields().length).toBe(2);
    expect(reloaded.getTextField('applicant.name').getText()).toBe('Priya Sharma');
    expect(reloaded.getCheckBox('consent').isChecked()).toBe(true);
  });

  // 21. Document structure preservation
  it('21. preserves metadata, attachments and existing structure across supported edits', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([595, 842]).drawText('Structured source', { x: 60, y: 760, size: 14, font });
    doc.setTitle('D008 Structure Fixture');
    doc.setAuthor('PDFly QA');
    await doc.attach(Buffer.from('attachment-bytes'), 'evidence.txt', { mimeType: 'text/plain' });
    const out = await applyEdits(asUpload(Buffer.from(await doc.save())), {
      pages: [{ id: 'p0', source: 0, rotation: 90 }],
      annotations: [{ type: 'rect', pageId: 'p0', x: 0.2, y: 0.2, width: 0.2, height: 0.1, color: '#1d4ed8', widthPt: 2 } as any],
    });
    const re = await PDFDocument.load(out.data, { updateMetadata: false });
    expect(re.getTitle()).toBe('D008 Structure Fixture');
    expect(re.getAuthor()).toBe('PDFly QA');
    const names = re.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
    expect(names?.has(PDFName.of('EmbeddedFiles'))).toBe(true);
    expect(re.getPage(0).getRotation().angle).toBe(90);
  });

  // 22. Authorization & quota regression
  it('22. preserves authentication (401 before 410) and quota (429) enforcement on editor endpoints', async () => {
    const pdf = await makeVectorPdf(1);
    (config as { requireAuthForJobs: boolean }).requireAuthForJobs = true;
    (config as { enableLegacyEditRender: boolean }).enableLegacyEditRender = false;
    const unauthRender = await request(app).post('/api/edit/render').attach('file', pdf, 'a.pdf');
    expect(unauthRender.status).toBe(401);
    expect(unauthRender.body.code).toBe('AUTH_REQUIRED');
    const unauthPreflight = await request(app).post('/api/edit/preflight').attach('file', pdf, 'a.pdf');
    expect(unauthPreflight.status).toBe(401);

    const user = await registerUser('quota');
    const authedRetired = await request(app)
      .post('/api/edit/render')
      .set('Authorization', `Bearer ${user.token}`)
      .attach('file', pdf, 'a.pdf');
    expect(authedRetired.status).toBe(410);

    (config as { enableLegacyEditRender: boolean }).enableLegacyEditRender = true;
    (config as { freeMonthlyJobQuota: number }).freeMonthlyJobQuota = 1;
    const first = await request(app)
      .post('/api/edit/apply')
      .set('Authorization', `Bearer ${user.token}`)
      .field('operations', JSON.stringify({ pages: [{ id: 'p0', source: 0 }] }))
      .attach('file', pdf, 'a.pdf');
    expect(first.status).toBe(200);
    const overQuota = await request(app)
      .post('/api/edit/render')
      .set('Authorization', `Bearer ${user.token}`)
      .attach('file', pdf, 'a.pdf');
    expect(overQuota.status).toBe(429);
    expect(overQuota.body.code).toBe('QUOTA_EXCEEDED');
  });

  // 23. Existing redaction restrictions
  it('23. keeps editor redaction disabled (400 EDITOR_REDACTION_DISABLED)', async () => {
    await expect(
      applyEdits(asUpload(await makeVectorPdf(1)), {
        pages: [{ id: 'p0', source: 0 }],
        annotations: [{ type: 'redact', pageId: 'p0', x: 0.1, y: 0.1, width: 0.3, height: 0.05 } as any],
      }),
    ).rejects.toMatchObject({ status: 400, code: 'EDITOR_REDACTION_DISABLED' });
  });

  // 24. Document switching & resource cleanup
  it('24. switching documents disposes the previous session with zero retained canvas pixels and no further work', async () => {
    const a = await openSession(await makeVectorPdf(3));
    const canvases = [0, 1, 2].map(() => createRecordingCanvas(1, 1));
    for (let i = 0; i < 3; i += 1) {
      await a.renderPageToCanvas({
        slotId: `a${i}`, sourceIndex: i, canvas: canvases[i], displayWidthPx: 300, displayHeightPx: 424, devicePixelRatio: 1, priority: 1,
      });
    }
    await a.renderThumbnail(0);
    expect(a.getTelemetry().retainedCanvasPixels).toBeGreaterThan(0);
    await a.dispose();
    const ta = a.getTelemetry();
    expect(ta.retainedCanvasPixels).toBe(0);
    expect(ta.retainedCanvasCount).toBe(0);
    expect(ta.thumbnailCacheSize).toBe(0);
    expect(canvases.every((c) => c.width === 0 && c.height === 0)).toBe(true);
    expect((await a.renderPageToCanvas({
      slotId: 'late', sourceIndex: 0, canvas: createRecordingCanvas(1, 1), displayWidthPx: 10, displayHeightPx: 10, priority: 0,
    })).status).toBe('cancelled');
    await expect(a.renderThumbnail(0)).rejects.toMatchObject({ code: 'SESSION_DISPOSED' });

    const b = await openSession(await makeRasterPdf('f19'));
    try {
      expect(b.numPages).toBe(1);
      expect(b.getTelemetry().retainedCanvasPixels).toBe(0);
    } finally {
      await b.dispose();
    }
  });

  // 25. Existing tool regression coverage
  it('25. existing non-editor tools and editor preflight/apply endpoints keep working', async () => {
    const pdf = await makeVectorPdf(2);
    const rotate = await request(app).post('/api/rotate').field('degrees', '90').attach('file', pdf, 'r.pdf');
    expect(rotate.status).toBe(200);
    const preflight = await request(app).post('/api/edit/preflight').attach('file', await makeRasterPdf('f10'), 'f10.pdf');
    expect(preflight.status).toBe(200);
    expect(preflight.body.preflight.hasEmbeddedRasterImages).toBe(true);
    const apply = await request(app)
      .post('/api/edit/apply')
      .field('operations', JSON.stringify({
        pages: [{ id: 'p0', source: 0 }],
        annotations: [{ type: 'stamp', pageId: 'p0', x: 0.5, y: 0.2, width: 0.3, height: 0.1, label: 'OK', color: '#16a34a' }],
      }))
      .attach('file', await makeRasterPdf('f10'), 'f10.pdf');
    expect(apply.status).toBe(200);
  });
});
