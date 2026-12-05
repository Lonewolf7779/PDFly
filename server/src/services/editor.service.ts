import path from 'node:path';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFRef,
  PDFString,
  StandardFonts,
  degrees,
  rgb,
  type PDFFont,
} from 'pdf-lib';
import { createCanvas, ImageData, Path2D } from '@napi-rs/canvas';
import { config } from '../config';
import { AppError } from '../errors';
import {
  MAX_CANVAS_DIMENSION,
  MAX_PDF_PAGES,
  RenderBudgetTracker,
  safeSharp,
  validateCanvasDimensions,
  validatePageDimensionsPt,
  validatePdfViewBox,
} from '../security/guards';
import { baseName, hasSignature } from '../utils/files';
import { type OutputFile, type UploadedFile } from './pdf.service';
import {
  inspectLoadedPdfDocument,
  inspectPdfPreflight,
  type DocumentPreflight,
} from './pdf-preflight';
import {
  CoordinateSpaceError,
  applyNestedViewCrop,
  combineRotations,
  extractProjectedTextBlocks,
  getViewDimensionsPt,
  parseSupportedRotation,
  pdfBoxToViewNormalizedRect,
  pdfViewArrayToBox,
  resolveActiveCropBox,
  validateUserUnit,
  viewNormalizedRectToPdfBox,
  viewNormalizedToPdfPoint,
  type PdfBox,
  type SupportedRotation,
} from './pdf-coordinates';

export { inspectLoadedPdfDocument, inspectPdfPreflight, type DocumentPreflight };

export type Crop = { x: number; y: number; width: number; height: number };

export type PageSpec = {
  id: string;
  source: number | null;
  width?: number;
  height?: number;
  crop?: Crop;
  rotation?: number;
};

export type Point = { x: number; y: number };

export type TextMask = { x: number; y: number; width: number; height: number };

export type ExistingTextBlock = {
  id: string;
  text: string;
  x: number;
  y: number;
  boxX: number;
  boxY: number;
  boxWidth: number;
  boxHeight: number;
  fontSize: number;
  font: 'helvetica' | 'times' | 'courier';
  angleDeg?: number;
};

export type Annotation =
  | {
      type: 'text';
      pageId: string;
      x: number;
      y: number;
      text: string;
      color: string;
      fontSize: number;
      font: string;
      bold?: boolean;
      italic?: boolean;
      backgroundColor?: string;
      opacity?: number;
      mask?: TextMask;
      sourceTextId?: string;
    }
  | { type: 'highlight'; pageId: string; x: number; y: number; width: number; height: number; color: string; opacity?: number }
  | { type: 'underline'; pageId: string; x: number; y: number; width: number; height: number; color: string }
  | { type: 'strikethrough'; pageId: string; x: number; y: number; width: number; height: number; color: string }
  | { type: 'whiteout'; pageId: string; x: number; y: number; width: number; height: number; color?: string }
  | {
      type: 'rect';
      pageId: string;
      x: number;
      y: number;
      width: number;
      height: number;
      color: string;
      widthPt: number;
      fillColor?: string;
      opacity?: number;
    }
  | {
      type: 'ellipse';
      pageId: string;
      x: number;
      y: number;
      width: number;
      height: number;
      color: string;
      widthPt: number;
      fillColor?: string;
      opacity?: number;
    }
  | { type: 'line'; pageId: string; x1: number; y1: number; x2: number; y2: number; color: string; widthPt: number; opacity?: number }
  | { type: 'arrow'; pageId: string; x1: number; y1: number; x2: number; y2: number; color: string; widthPt: number; opacity?: number }
  | { type: 'pen'; pageId: string; points: Point[]; color: string; widthPt: number; opacity?: number }
  | {
      type: 'field';
      pageId: string;
      x: number;
      y: number;
      width: number;
      height: number;
      value: string;
      color: string;
      fontSize: number;
      font?: string;
      checkbox?: boolean;
      name?: string;
    }
  | { type: 'image'; pageId: string; x: number; y: number; width: number; height: number; dataUrl: string; opacity?: number }
  | { type: 'stamp'; pageId: string; x: number; y: number; width: number; height: number; label: string; color: string; opacity?: number }
  | { type: 'symbol'; pageId: string; x: number; y: number; symbol: 'check' | 'cross' | 'dot'; sizePt: number; color: string }
  | { type: 'note'; pageId: string; x: number; y: number; width: number; height: number; text: string; color: string }
  | { type: 'link'; pageId: string; x: number; y: number; width: number; height: number; url?: string; targetPage?: number };

export type GenuineTextReplacementCommand = {
  sourceRef: {
    version: 1;
    documentFingerprint: string;
    pageIndex: number;
    pageRefTag: string;
    streamRefTag: string;
    streamIndex: number;
    operatorIndex: number;
    operatorTokenStart: number;
    operatorTokenEnd: number;
    stringTokenStart: number;
    stringTokenEnd: number;
    originalEncodedHex: string;
    originalText: string;
    fontResourceName: string;
    fontRefTag?: string;
    fontSize: number;
    textState: { tc: number; tw: number; tz: number; ts: number };
  };
  replacementText: string;
};

export type EditOperations = {
  pages: PageSpec[];
  annotations?: Annotation[];
  genuineTextReplacements?: GenuineTextReplacementCommand[];
};

export type FormField = {
  name: string;
  type: 'text' | 'checkbox';
  value: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type RenderedPage = {
  id: string;
  source: number;
  image: string;
  width: number;
  height: number;
  pageWidthPt: number;
  pageHeightPt: number;
  fields: FormField[];
  textBlocks: ExistingTextBlock[];
  rotation?: number;
};

export type LoadedPdfjs = any;

let pdfjsPromise: Promise<LoadedPdfjs> | null = null;
const STANDARD_FONTS_DIR = `${path
  .join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts')
  .replace(/\\/g, '/')}/`;

export function getPdfjs(): Promise<LoadedPdfjs> {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs').then((module) => {
      globalThis.Path2D = Path2D as never;
      globalThis.ImageData = ImageData as never;
      return module;
    });
  }
  return pdfjsPromise;
}

export function pdfjsDocParams(
  buffer: Buffer,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    data: new Uint8Array(buffer),
    standardFontDataUrl: STANDARD_FONTS_DIR,
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
    ...extra,
  };
}

export function createPdfCanvasFactory(renderBudget?: RenderBudgetTracker) {
  return {
    create(width: number, height: number) {
      const dims = renderBudget
        ? renderBudget.reserveCanvas(width, height)
        : {
            width: Math.max(1, Math.floor(width)),
            height: Math.max(1, Math.floor(height)),
          };
      const canvas = createCanvas(dims.width, dims.height);
      return { canvas, context: canvas.getContext('2d') };
    },
    destroy(entry: { canvas: { width: number; height: number } }) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    },
  };
}

function clamp(value: number, minimum = 0, maximum = 1): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function checkboxValue(value: unknown): string {
  const normalized = String(value ?? '').toLowerCase().replace(/^\//, '');
  return ['yes', 'on', 'true', '1', 'x'].includes(normalized) ? 'X' : '';
}

export function removeFormWidgets(page: PDFPage): void {
  const entry = page.node.get(PDFName.of('Annots'));
  if (!entry) return;
  const annotations = entry instanceof PDFArray ? entry : page.node.context.lookup(entry, PDFArray);
  if (!annotations || !(annotations instanceof PDFArray)) return;
  for (let index = annotations.size() - 1; index >= 0; index -= 1) {
    const item = annotations.get(index);
    const dict = item instanceof PDFDict ? item : page.node.context.lookup(item, PDFDict);
    const subtype = dict?.get(PDFName.of('Subtype'));
    if (subtype && String(subtype) === '/Widget') annotations.remove(index);
  }
}

function normalizeCrop(crop?: Crop): Crop {
  if (!crop) return { x: 0, y: 0, width: 1, height: 1 };
  const x = clamp(crop.x);
  const y = clamp(crop.y);
  return {
    x,
    y,
    width: clamp(crop.width, 0.05, 1 - x),
    height: clamp(crop.height, 0.05, 1 - y),
  };
}

export async function renderPages(
  file: UploadedFile,
  options: { dpi: number; pages?: PageSpec[] },
): Promise<RenderedPage[]> {
  if (!Number.isFinite(options.dpi) || options.dpi < 36 || options.dpi > 220) {
    throw new AppError('Invalid render DPI.', 400, 'INVALID_OPTIONS');
  }
  const renderBudget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);
  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory(renderBudget);

  let document: LoadedPdfjs;
  try {
    document = await pdfjs.getDocument(pdfjsDocParams(file.buffer, { canvasFactory: factory })).promise;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('Could not render this PDF. It may be password-protected or corrupted.', 422, 'UNREADABLE_PDF');
  }

  if (document.numPages === 0) throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');
  if (document.numPages > MAX_PDF_PAGES) {
    throw new AppError(`PDFs with more than ${MAX_PDF_PAGES} pages are not supported.`, 413, 'TOO_MANY_PAGES');
  }

  const requested: PageSpec[] = options.pages?.length
    ? options.pages
    : Array.from({ length: Math.min(document.numPages, 60) }, (_, index) => ({
        id: `p${index}`,
        source: index,
      }));

  if (requested.length > 60) throw new AppError('Render at most 60 pages at a time.', 413, 'TOO_MANY_PAGES');

  const results: RenderedPage[] = [];
  const scale = options.dpi / 72;

  for (const spec of requested) {
    const source = Number(spec.source);
    if (!Number.isInteger(source) || source < 0 || source >= document.numPages) {
      throw new AppError(`Page ${source + 1} does not exist in this document.`);
    }

    const page = await document.getPage(source + 1);
    validatePdfViewBox(page.view);
    let intrinsicRotation: SupportedRotation;
    let extraRotation: SupportedRotation;
    let userUnit: number;
    try {
      intrinsicRotation = parseSupportedRotation(page.rotate ?? 0);
      extraRotation = parseSupportedRotation(spec.rotation ?? 0);
      userUnit = validateUserUnit(page.userUnit);
    } catch (err) {
      if (err instanceof CoordinateSpaceError) {
        throw new AppError(err.message, 422, 'UNSUPPORTED_COORDINATE_SPACE');
      }
      throw err;
    }
    const totalRotation = combineRotations(intrinsicRotation, extraRotation);
    const viewport = page.getViewport({ scale, rotation: totalRotation });
    const dims = renderBudget.reserveCanvas(viewport.width, viewport.height);
    const canvas = createCanvas(dims.width, dims.height);
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, viewport, canvasFactory: factory, background: '#ffffff' }).promise;

    const crop = normalizeCrop(spec.crop);
    const cropLeft = Math.round(crop.x * canvas.width);
    const cropTop = Math.round(crop.y * canvas.height);
    const cropWidth = Math.min(canvas.width - cropLeft, Math.max(1, Math.round(crop.width * canvas.width)));
    const cropHeight = Math.min(canvas.height - cropTop, Math.max(1, Math.round(crop.height * canvas.height)));

    let png = canvas.toBuffer('image/png');
    if (crop.x > 0 || crop.y > 0 || crop.width < 1 || crop.height < 1) {
      png = await safeSharp(png).extract({ left: cropLeft, top: cropTop, width: cropWidth, height: cropHeight }).png().toBuffer();
    }

    const baseActiveBox = pdfViewArrayToBox(page.view as number[]);
    const effectiveActiveBox = spec.crop
      ? applyNestedViewCrop(baseActiveBox, crop, totalRotation)
      : baseActiveBox;
    const { viewWidthPt: cropPtWidth, viewHeightPt: cropPtHeight } = getViewDimensionsPt(
      effectiveActiveBox,
      totalRotation,
      userUnit,
    );

    const [rawAnnotations, textContent] = await Promise.all([
      page.getAnnotations({ intent: 'display' }),
      page.getTextContent(),
    ]);
    const fields: FormField[] = rawAnnotations
      .filter((annotation: LoadedPdfjs) => Boolean(annotation.fieldName) && Array.isArray(annotation.rect))
      .flatMap((annotation: LoadedPdfjs) => {
        const rawBox = pdfViewArrayToBox(annotation.rect as number[]);
        const viewRect = pdfBoxToViewNormalizedRect(rawBox, effectiveActiveBox, totalRotation);
        if (
          viewRect.x + viewRect.width <= 0 ||
          viewRect.x >= 1 ||
          viewRect.y + viewRect.height <= 0 ||
          viewRect.y >= 1
        ) {
          return [];
        }
        return [
          {
            name: String(annotation.fieldName),
            type: Boolean(annotation.checkBox) || annotation.subtype === '/Btn' ? 'checkbox' : 'text',
            value: checkboxValue(annotation.fieldValue),
            x: clamp(viewRect.x),
            y: clamp(viewRect.y),
            width: clamp(viewRect.width, 0.01, 1),
            height: clamp(viewRect.height, 0.01, 1),
          },
        ];
      });
    const textBlocks: ExistingTextBlock[] = extractProjectedTextBlocks(
      textContent,
      effectiveActiveBox,
      totalRotation,
      spec.id,
      userUnit,
    );

    results.push({
      id: spec.id,
      source,
      image: `data:image/png;base64,${png.toString('base64')}`,
      width: cropWidth,
      height: cropHeight,
      pageWidthPt: cropPtWidth,
      pageHeightPt: cropPtHeight,
      fields,
      textBlocks,
      rotation: extraRotation || undefined,
    });
  }

  return results;
}

export function parseHexColor(hex: string) {
  const normalized = /^#?[0-9a-f]{6}$/i.test(hex) ? hex.replace('#', '') : '000000';
  const red = parseInt(normalized.slice(0, 2), 16) / 255;
  const green = parseInt(normalized.slice(2, 4), 16) / 255;
  const blue = parseInt(normalized.slice(4, 6), 16) / 255;
  return rgb(red, green, blue);
}

function resolveStandardFont(name: string, bold?: boolean, italic?: boolean): StandardFonts {
  const base = name.toLowerCase();
  const isBold = Boolean(bold) || base.includes('bold');
  const isItalic = Boolean(italic) || base.includes('italic') || base.includes('oblique');

  if (base.includes('times')) {
    if (isBold && isItalic) return StandardFonts.TimesRomanBoldItalic;
    if (isBold) return StandardFonts.TimesRomanBold;
    if (isItalic) return StandardFonts.TimesRomanItalic;
    return StandardFonts.TimesRoman;
  }
  if (base.includes('courier')) {
    if (isBold && isItalic) return StandardFonts.CourierBoldOblique;
    if (isBold) return StandardFonts.CourierBold;
    if (isItalic) return StandardFonts.CourierOblique;
    return StandardFonts.Courier;
  }
  if (isBold && isItalic) return StandardFonts.HelveticaBoldOblique;
  if (isBold) return StandardFonts.HelveticaBold;
  if (isItalic) return StandardFonts.HelveticaOblique;
  return StandardFonts.Helvetica;
}

function cssFontSpec(pxSize: number, name: string, bold?: boolean, italic?: boolean): string {
  const base = name.toLowerCase();
  const isBold = Boolean(bold) || base.includes('bold');
  const isItalic = Boolean(italic) || base.includes('italic');
  const family = base.includes('times')
    ? 'serif'
    : base.includes('courier')
      ? 'monospace'
      : 'sans-serif';
  return `${isItalic ? 'italic ' : ''}${isBold ? 'bold ' : ''}${pxSize}px ${family}`;
}

function canEncodeWithFont(font: PDFFont, text: string): boolean {
  try {
    font.encodeText(text);
    return true;
  } catch {
    return false;
  }
}

async function drawUnicodeLineAsImage(
  page: PDFPage,
  document: PDFDocument,
  line: string,
  x: number,
  baselineY: number,
  size: number,
  colorHex: string,
  fontName: string,
  bold?: boolean,
  italic?: boolean,
  opacity = 1,
  rotationDeg: SupportedRotation = 0,
): Promise<void> {
  if (!line.trim()) return;
  const boundedLine = line.slice(0, 500);
  const scale = 3;
  const pxSize = Math.min(288, Math.max(12, Math.round(size * scale)));
  const measureCanvas = createCanvas(16, 16);
  const measureCtx = measureCanvas.getContext('2d');
  const fontSpec = cssFontSpec(pxSize, fontName, bold, italic);
  measureCtx.font = fontSpec;
  const metrics = measureCtx.measureText(boundedLine);
  const rawW = Math.min(MAX_CANVAS_DIMENSION, Math.max(8, Math.ceil(metrics.width + pxSize * 0.5)));
  const rawH = Math.min(MAX_CANVAS_DIMENSION, Math.max(8, Math.ceil(pxSize * 1.6)));
  const { width: canvasW, height: canvasH } = validateCanvasDimensions(rawW, rawH);

  const canvas = createCanvas(canvasW, canvasH);
  const ctx = canvas.getContext('2d');
  ctx.font = fontSpec;
  ctx.fillStyle = /^#[0-9a-f]{6}$/i.test(colorHex) ? colorHex : '#000000';
  ctx.textBaseline = 'alphabetic';
  const baselinePx = Math.round(pxSize * 1.1);
  ctx.fillText(boundedLine, 0, baselinePx);

  const embedded = await document.embedPng(canvas.toBuffer('image/png'));
  const drawW = canvasW / scale;
  const drawH = canvasH / scale;
  const descentOffset = (canvasH - baselinePx) / scale;
  // Offset along local -Y (descent direction) relative to rotationDeg
  const rad = (rotationDeg * Math.PI) / 180;
  const anchorX = x + Math.sin(rad) * descentOffset;
  const anchorY = baselineY - Math.cos(rad) * descentOffset;
  page.drawImage(embedded, {
    x: anchorX,
    y: anchorY,
    width: drawW,
    height: drawH,
    opacity,
    rotate: degrees(rotationDeg),
  });
}

export async function drawSafeText(
  page: PDFPage,
  document: PDFDocument,
  fonts: Map<string, PDFFont>,
  text: string,
  x: number,
  y: number,
  options: {
    color: string;
    fontSize: number;
    font: string;
    bold?: boolean;
    italic?: boolean;
    maxWidth?: number;
    opacity?: number;
    rotationDeg?: SupportedRotation;
  },
): Promise<void> {
  const stdFont = resolveStandardFont(options.font, options.bold, options.italic);
  let font = fonts.get(stdFont);
  if (!font) {
    font = await document.embedFont(stdFont);
    fonts.set(stdFont, font);
  }
  const rot = options.rotationDeg ?? 0;
  const rad = (rot * Math.PI) / 180;
  let size = Math.max(4, options.fontSize);
  const lines = text.split('\n');
  if (options.maxWidth) {
    const longest = lines.reduce((max, line) => {
      const width = canEncodeWithFont(font, line)
        ? font.widthOfTextAtSize(line, size)
        : line.length * size * 0.55;
      return Math.max(max, width);
    }, 0);
    if (longest > options.maxWidth) size = Math.max(4, size * (options.maxWidth / longest));
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line) continue;
    const stepDown = index * size * 1.25;
    // Step down in rotated view (-local Y = (+sin(rot), -cos(rot)))
    const lineX = x + Math.sin(rad) * stepDown;
    const lineY = y - Math.cos(rad) * stepDown;
    if (canEncodeWithFont(font, line)) {
      page.drawText(line, {
        x: lineX,
        y: lineY,
        size,
        font,
        color: parseHexColor(options.color),
        opacity: options.opacity,
        rotate: degrees(rot),
      });
    } else {
      await drawUnicodeLineAsImage(
        page,
        document,
        line,
        lineX,
        lineY,
        size,
        options.color,
        options.font,
        options.bold,
        options.italic,
        options.opacity ?? 1,
        rot,
      );
    }
  }
}

async function decodeDataUrlBuffer(dataUrl: string): Promise<{ buffer: Buffer; mime: string }> {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl.trim());
  if (!match) throw new AppError('Invalid embedded image data.', 400);
  const mime = match[1].toLowerCase();
  const isBase64 = Boolean(match[2]);
  const raw = isBase64
    ? Buffer.from(match[3], 'base64')
    : Buffer.from(decodeURIComponent(match[3]), 'utf8');
  if (raw.length === 0 || raw.length > 15 * 1024 * 1024) {
    throw new AppError('Embedded image must be under 15 MB.', 413);
  }
  return { buffer: raw, mime };
}

function attachLinkAnnotation(
  page: PDFPage,
  document: PDFDocument,
  allPages: PDFPage[],
  annotation: Extract<Annotation, { type: 'link' }>,
  activeBox: PdfBox,
  totalRotation: SupportedRotation,
): void {
  const pdfRect = viewNormalizedRectToPdfBox(
    {
      x: annotation.x,
      y: annotation.y,
      width: clamp(annotation.width, 0.01, 1),
      height: clamp(annotation.height, 0.01, 1),
    },
    activeBox,
    totalRotation,
  );
  const rectArray = document.context.obj([
    PDFNumber.of(pdfRect.x),
    PDFNumber.of(pdfRect.y),
    PDFNumber.of(pdfRect.x + pdfRect.width),
    PDFNumber.of(pdfRect.y + pdfRect.height),
  ]);

  let linkDict: PDFDict | null = null;
  if (annotation.targetPage && annotation.targetPage >= 1 && annotation.targetPage <= allPages.length) {
    const destPage = allPages[annotation.targetPage - 1];
    linkDict = document.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: rectArray,
      Border: [0, 0, 0],
      Dest: [destPage.ref, 'XYZ', null, null, null],
    });
  } else if (annotation.url && annotation.url.trim()) {
    const rawUrl = annotation.url.trim();
    const safeUrl = /^(https?:\/\/|mailto:|tel:)/i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    linkDict = document.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: rectArray,
      Border: [0, 0, 0],
      A: {
        Type: 'Action',
        S: 'URI',
        URI: PDFString.of(safeUrl),
      },
    });
  }

  if (!linkDict) return;
  const linkRef = document.context.register(linkDict);
  const existingRaw = page.node.get(PDFName.of('Annots'));
  const existing = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  if (existing instanceof PDFArray) {
    if (existingRaw instanceof PDFRef) {
      const sharedAcrossPages = allPages.some(
        (other) => other !== page && other.node.get(PDFName.of('Annots')) === existingRaw,
      );
      if (sharedAcrossPages) {
        const clonedAnnots = document.context.obj(
          Array.from({ length: existing.size() }, (_, idx) => existing.get(idx)),
        );
        clonedAnnots.push(linkRef);
        page.node.set(PDFName.of('Annots'), clonedAnnots);
        return;
      }
    }
    existing.push(linkRef);
  } else {
    page.node.set(PDFName.of('Annots'), document.context.obj([linkRef]));
  }
}

async function drawAnnotation(
  page: PDFPage,
  document: PDFDocument,
  allPages: PDFPage[],
  fonts: Map<string, PDFFont>,
  annotation: Annotation,
  activeBox: PdfBox,
  totalRotation: SupportedRotation,
  userUnit = 1,
): Promise<void> {
  const { viewWidthUnits, viewHeightUnits } = getViewDimensionsPt(activeBox, totalRotation, 1);
  const unitScale = 1 / Math.max(0.001, userUnit);

  if (annotation.type === 'link') {
    attachLinkAnnotation(page, document, allPages, annotation, activeBox, totalRotation);
    return;
  }

  if (annotation.type === 'whiteout') {
    const rawColor = annotation.color?.trim().toLowerCase();
    if (rawColor && rawColor !== '#ffffff' && rawColor !== 'ffffff') {
      throw new AppError(
        'Blackout/colored redaction overlays are disabled in the visual PDF editor because underlying PDF text remains extractable. Whiteout only supports visual white masking (#ffffff); use /api/redact-pdf for permanent content removal.',
        400,
        'EDITOR_REDACTION_DISABLED',
      );
    }
    const pdfRect = viewNormalizedRectToPdfBox(
      { x: annotation.x, y: annotation.y, width: annotation.width, height: annotation.height },
      activeBox,
      totalRotation,
    );
    page.drawRectangle({
      x: pdfRect.x,
      y: pdfRect.y,
      width: pdfRect.width,
      height: pdfRect.height,
      color: parseHexColor('#ffffff'),
      opacity: 1,
    });
    return;
  }

  if (annotation.type === 'image') {
    const normW = clamp(annotation.width, 0.01, 1);
    const normH = clamp(annotation.height, 0.01, 1);
    const drawW = Math.max(4, viewWidthUnits * normW);
    const drawH = Math.max(4, viewHeightUnits * normH);
    const anchor = viewNormalizedToPdfPoint(
      annotation.x,
      annotation.y + normH,
      activeBox,
      totalRotation,
    );
    const { buffer, mime } = await decodeDataUrlBuffer(annotation.dataUrl);
    const imgMeta = await safeSharp(buffer).metadata();
    if (!imgMeta.width || !imgMeta.height) {
      throw new AppError('Invalid embedded image dimensions.', 422, 'INVALID_IMAGE_DIMENSIONS');
    }
    const embedded =
      mime === 'image/jpeg' || mime === 'image/jpg'
        ? await document.embedJpg(buffer)
        : await document.embedPng(
            mime === 'image/png' ? buffer : await safeSharp(buffer).png().toBuffer(),
          );
    page.drawImage(embedded, {
      x: anchor.x,
      y: anchor.y,
      width: drawW,
      height: drawH,
      opacity: annotation.opacity ?? 1,
      rotate: degrees(totalRotation),
    });
    return;
  }

  const color = parseHexColor(annotation.color);

  if (annotation.type === 'text') {
    const fontUnits = annotation.fontSize * unitScale;
    if (annotation.mask) {
      const maskBox = viewNormalizedRectToPdfBox(annotation.mask, activeBox, totalRotation);
      page.drawRectangle({
        x: maskBox.x,
        y: maskBox.y,
        width: maskBox.width,
        height: maskBox.height,
        color: parseHexColor(annotation.backgroundColor || '#ffffff'),
        opacity: 1,
      });
    } else if (annotation.backgroundColor) {
      const lines = annotation.text.split('\n');
      const longest = Math.max(...lines.map((line) => line.length), 1);
      const estWNorm = (longest * fontUnits * 0.56 + 6) / Math.max(1, viewWidthUnits);
      const estHNorm = (((lines.length - 1) * 1.25 + 1.18) * fontUnits) / Math.max(1, viewHeightUnits);
      const ascentNorm = (fontUnits * 0.88) / Math.max(1, viewHeightUnits);
      const bgBox = viewNormalizedRectToPdfBox(
        {
          x: annotation.x - 3 / Math.max(1, viewWidthUnits),
          y: annotation.y - ascentNorm,
          width: estWNorm,
          height: estHNorm,
        },
        activeBox,
        totalRotation,
      );
      page.drawRectangle({
        x: bgBox.x,
        y: bgBox.y,
        width: bgBox.width,
        height: bgBox.height,
        color: parseHexColor(annotation.backgroundColor),
        opacity: annotation.opacity ?? 1,
      });
    }
    if (!annotation.text.trim()) return;
    const start = viewNormalizedToPdfPoint(annotation.x, annotation.y, activeBox, totalRotation);
    await drawSafeText(page, document, fonts, annotation.text, start.x, start.y, {
      color: annotation.color,
      fontSize: fontUnits,
      font: annotation.font,
      bold: annotation.bold,
      italic: annotation.italic,
      opacity: annotation.opacity,
      rotationDeg: totalRotation,
    });
    return;
  }

  if (annotation.type === 'symbol') {
    const center = viewNormalizedToPdfPoint(annotation.x, annotation.y, activeBox, totalRotation);
    const s = Math.max(6, annotation.sizePt * unitScale);
    const stroke = Math.max(1.6, s * 0.16);
    if (annotation.symbol === 'dot') {
      page.drawCircle({ x: center.x, y: center.y, size: s * 0.35, color });
      return;
    }
    const du = (pt: number) => pt / Math.max(1, viewWidthUnits);
    const dv = (pt: number) => pt / Math.max(1, viewHeightUnits);
    if (annotation.symbol === 'cross') {
      const half = s * 0.42;
      page.drawLine({
        start: viewNormalizedToPdfPoint(annotation.x - du(half), annotation.y - dv(half), activeBox, totalRotation),
        end: viewNormalizedToPdfPoint(annotation.x + du(half), annotation.y + dv(half), activeBox, totalRotation),
        thickness: stroke,
        color,
      });
      page.drawLine({
        start: viewNormalizedToPdfPoint(annotation.x - du(half), annotation.y + dv(half), activeBox, totalRotation),
        end: viewNormalizedToPdfPoint(annotation.x + du(half), annotation.y - dv(half), activeBox, totalRotation),
        thickness: stroke,
        color,
      });
      return;
    }
    // Checkmark oriented in view space (note +dv is downward in view space)
    const p1 = viewNormalizedToPdfPoint(annotation.x - du(s * 0.42), annotation.y + dv(s * 0.02), activeBox, totalRotation);
    const p2 = viewNormalizedToPdfPoint(annotation.x - du(s * 0.1), annotation.y + dv(s * 0.36), activeBox, totalRotation);
    const p3 = viewNormalizedToPdfPoint(annotation.x + du(s * 0.48), annotation.y - dv(s * 0.38), activeBox, totalRotation);
    page.drawLine({ start: p1, end: p2, thickness: stroke, color });
    page.drawLine({ start: p2, end: p3, thickness: stroke, color });
    return;
  }

  if (annotation.type === 'stamp') {
    const stampBox = viewNormalizedRectToPdfBox(
      { x: annotation.x, y: annotation.y, width: annotation.width, height: annotation.height },
      activeBox,
      totalRotation,
    );
    const wView = viewWidthUnits * annotation.width;
    const hView = viewHeightUnits * annotation.height;
    const opacity = annotation.opacity ?? 0.88;
    page.drawRectangle({
      x: stampBox.x,
      y: stampBox.y,
      width: stampBox.width,
      height: stampBox.height,
      borderColor: color,
      borderWidth: 2.2 * unitScale,
      color,
      opacity: opacity * 0.08,
      borderOpacity: opacity,
    });
    const font = await document.embedFont(StandardFonts.HelveticaBold);
    fonts.set(StandardFonts.HelveticaBold, font);
    const label = annotation.label.toUpperCase();
    let fontSize = Math.max(8 * unitScale, hView * 0.48);
    if (canEncodeWithFont(font, label)) {
      const measured = font.widthOfTextAtSize(label, fontSize);
      if (measured > wView * 0.86) fontSize = Math.max(7 * unitScale, fontSize * ((wView * 0.86) / measured));
      const finalW = font.widthOfTextAtSize(label, fontSize);
      const textStartU = annotation.x + ((wView - finalW) / 2) / Math.max(1, viewWidthUnits);
      const textBaseV = annotation.y + annotation.height - ((hView - fontSize * 0.75) / 2) / Math.max(1, viewHeightUnits);
      const pos = viewNormalizedToPdfPoint(textStartU, textBaseV, activeBox, totalRotation);
      page.drawText(label, {
        x: pos.x,
        y: pos.y,
        size: fontSize,
        font,
        color,
        opacity,
        rotate: degrees(totalRotation),
      });
    } else {
      const pos = viewNormalizedToPdfPoint(
        annotation.x + 6 / Math.max(1, viewWidthUnits),
        annotation.y + annotation.height * 0.68,
        activeBox,
        totalRotation,
      );
      await drawSafeText(page, document, fonts, label, pos.x, pos.y, {
        color: annotation.color,
        fontSize,
        font: 'helvetica-bold',
        bold: true,
        maxWidth: Math.max(12, wView - 12),
        opacity,
        rotationDeg: totalRotation,
      });
    }
    return;
  }

  if (annotation.type === 'note') {
    const noteBox = viewNormalizedRectToPdfBox(
      { x: annotation.x, y: annotation.y, width: annotation.width, height: annotation.height },
      activeBox,
      totalRotation,
    );
    const wView = viewWidthUnits * annotation.width;
    page.drawRectangle({
      x: noteBox.x,
      y: noteBox.y,
      width: noteBox.width,
      height: noteBox.height,
      color: parseHexColor('#fef9c3'),
      borderColor: color,
      borderWidth: 1.4 * unitScale,
      opacity: 0.96,
    });
    if (annotation.text.trim()) {
      const pos = viewNormalizedToPdfPoint(
        annotation.x + (6 * unitScale) / Math.max(1, viewWidthUnits),
        annotation.y + (15 * unitScale) / Math.max(1, viewHeightUnits),
        activeBox,
        totalRotation,
      );
      await drawSafeText(page, document, fonts, annotation.text, pos.x, pos.y, {
        color: '#1e293b',
        fontSize: 10 * unitScale,
        font: 'helvetica',
        maxWidth: Math.max(16, wView - 12 * unitScale),
        rotationDeg: totalRotation,
      });
    }
    return;
  }

  if (annotation.type === 'field') {
    const wView = viewWidthUnits * annotation.width;
    const hView = viewHeightUnits * annotation.height;
    if (annotation.checkbox) {
      if (annotation.value) {
        const size = Math.min(wView, hView) * 0.8;
        const pos = viewNormalizedToPdfPoint(
          annotation.x + ((wView - size) / 2) / Math.max(1, viewWidthUnits),
          annotation.y + annotation.height - ((hView - size) / 2) / Math.max(1, viewHeightUnits),
          activeBox,
          totalRotation,
        );
        page.drawText('X', {
          x: pos.x,
          y: pos.y,
          size,
          font: await document.embedFont(StandardFonts.HelveticaBold),
          color,
          rotate: degrees(totalRotation),
        });
      }
      return;
    }
    if (!annotation.value) return;
    const pos = viewNormalizedToPdfPoint(
      annotation.x + (3 * unitScale) / Math.max(1, viewWidthUnits),
      annotation.y + annotation.height * 0.75,
      activeBox,
      totalRotation,
    );
    await drawSafeText(page, document, fonts, annotation.value, pos.x, pos.y, {
      color: annotation.color,
      fontSize: annotation.fontSize * unitScale,
      font: annotation.font ?? 'helvetica',
      maxWidth: Math.max(10, wView - 6 * unitScale),
      rotationDeg: totalRotation,
    });
    return;
  }

  if (annotation.type === 'highlight') {
    const hlBox = viewNormalizedRectToPdfBox(
      { x: annotation.x, y: annotation.y, width: annotation.width, height: annotation.height },
      activeBox,
      totalRotation,
    );
    page.drawRectangle({
      x: hlBox.x,
      y: hlBox.y,
      width: hlBox.width,
      height: hlBox.height,
      color,
      opacity: annotation.opacity ?? 0.36,
    });
    return;
  }

  if (annotation.type === 'underline' || annotation.type === 'strikethrough') {
    const vLine =
      annotation.type === 'underline'
        ? annotation.y + annotation.height
        : annotation.y + annotation.height * 0.5;
    const hView = viewHeightUnits * annotation.height;
    page.drawLine({
      start: viewNormalizedToPdfPoint(annotation.x, vLine, activeBox, totalRotation),
      end: viewNormalizedToPdfPoint(annotation.x + annotation.width, vLine, activeBox, totalRotation),
      thickness: Math.max(1.5 * unitScale, hView * 0.12),
      color,
    });
    return;
  }

  if (annotation.type === 'rect') {
    const rectBox = viewNormalizedRectToPdfBox(
      { x: annotation.x, y: annotation.y, width: annotation.width, height: annotation.height },
      activeBox,
      totalRotation,
    );
    const opacity = annotation.opacity ?? 1;
    page.drawRectangle({
      x: rectBox.x,
      y: rectBox.y,
      width: rectBox.width,
      height: rectBox.height,
      borderColor: color,
      borderWidth: annotation.widthPt * unitScale,
      borderOpacity: opacity,
      ...(annotation.fillColor
        ? { color: parseHexColor(annotation.fillColor), opacity: opacity * 0.35 }
        : {}),
    });
    return;
  }

  if (annotation.type === 'ellipse') {
    const elBox = viewNormalizedRectToPdfBox(
      { x: annotation.x, y: annotation.y, width: annotation.width, height: annotation.height },
      activeBox,
      totalRotation,
    );
    const opacity = annotation.opacity ?? 1;
    page.drawEllipse({
      x: elBox.x + elBox.width / 2,
      y: elBox.y + elBox.height / 2,
      xScale: elBox.width / 2,
      yScale: elBox.height / 2,
      borderColor: color,
      borderWidth: annotation.widthPt * unitScale,
      borderOpacity: opacity,
      ...(annotation.fillColor
        ? { color: parseHexColor(annotation.fillColor), opacity: opacity * 0.35 }
        : {}),
    });
    return;
  }

  if (annotation.type === 'line') {
    page.drawLine({
      start: viewNormalizedToPdfPoint(annotation.x1, annotation.y1, activeBox, totalRotation),
      end: viewNormalizedToPdfPoint(annotation.x2, annotation.y2, activeBox, totalRotation),
      thickness: annotation.widthPt * unitScale,
      color,
      opacity: annotation.opacity ?? 1,
    });
    return;
  }

  if (annotation.type === 'arrow') {
    const start = viewNormalizedToPdfPoint(annotation.x1, annotation.y1, activeBox, totalRotation);
    const end = viewNormalizedToPdfPoint(annotation.x2, annotation.y2, activeBox, totalRotation);
    const thickness = annotation.widthPt * unitScale;
    const opacity = annotation.opacity ?? 1;
    page.drawLine({ start, end, thickness, color, opacity });
    const angle = Math.atan2(end.y - start.y, end.x - start.x);
    const headLength = Math.max(6 * unitScale, thickness * 4);
    const wing = Math.PI / 7;
    page.drawLine({
      start: end,
      end: {
        x: end.x - headLength * Math.cos(angle - wing),
        y: end.y - headLength * Math.sin(angle - wing),
      },
      thickness,
      color,
      opacity,
    });
    page.drawLine({
      start: end,
      end: {
        x: end.x - headLength * Math.cos(angle + wing),
        y: end.y - headLength * Math.sin(angle + wing),
      },
      thickness,
      color,
      opacity,
    });
    return;
  }

  if (annotation.points.length < 2) return;
  for (let index = 1; index < annotation.points.length; index += 1) {
    page.drawLine({
      start: viewNormalizedToPdfPoint(
        annotation.points[index - 1].x,
        annotation.points[index - 1].y,
        activeBox,
        totalRotation,
      ),
      end: viewNormalizedToPdfPoint(
        annotation.points[index].x,
        annotation.points[index].y,
        activeBox,
        totalRotation,
      ),
      thickness: annotation.widthPt * unitScale,
      color,
      opacity: annotation.opacity ?? 1,
    });
  }
}

const ALLOWED_ANNOTATION_TYPES = new Set([
  'text',
  'highlight',
  'underline',
  'strikethrough',
  'whiteout',
  'rect',
  'ellipse',
  'line',
  'arrow',
  'pen',
  'field',
  'image',
  'stamp',
  'symbol',
  'note',
  'link',
]);

async function loadPdfForEditor(file: UploadedFile): Promise<PDFDocument> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }
  try {
    return await PDFDocument.load(file.buffer, { updateMetadata: false });
  } catch {
    throw new AppError(
      'Could not read this PDF document. It may be password-protected or corrupted.',
      422,
      'UNREADABLE_PDF',
    );
  }
}

export async function renderPagesWithPreflight(
  file: UploadedFile,
  options: { dpi: number; pages?: PageSpec[] },
): Promise<{ pages: RenderedPage[]; preflight: DocumentPreflight }> {
  const sourceDoc = await loadPdfForEditor(file);
  const preflight = inspectLoadedPdfDocument(sourceDoc);
  // Stage J: Explicit raster-XObject containment on the legacy server render endpoint (BUG-ED-001)
  if (preflight.hasEmbeddedRasterImages) {
    throw new AppError(
      'Legacy server-side editor rendering is blocked for PDFs containing embedded raster images (BUG-ED-001). Use PDFly browser-native PDF.js rendering.',
      422,
      'LEGACY_RENDER_RASTER_BLOCKED',
    );
  }
  const pages = await renderPages(file, options);
  return { pages, preflight };
}

function describeBlockedStructures(flags: Array<[boolean, string]>): string {
  return flags
    .filter(([present]) => present)
    .map(([, label]) => label)
    .join(', ');
}

function materializeInheritedPageAttributes(page: PDFPage): void {
  const media = page.getMediaBox();
  if (!page.node.has(PDFName.of('MediaBox'))) {
    page.setMediaBox(media.x, media.y, media.width, media.height);
  }
  if (page.node.CropBox() && !page.node.has(PDFName.of('CropBox'))) {
    const crop = page.getCropBox();
    page.setCropBox(crop.x, crop.y, crop.width, crop.height);
  }
  const rot = page.getRotation().angle;
  if (rot !== 0 && !page.node.has(PDFName.of('Rotate'))) {
    page.setRotation(degrees(rot));
  }
  const inheritedRes = page.node.Resources();
  if (inheritedRes && !page.node.has(PDFName.of('Resources'))) {
    page.node.set(PDFName.of('Resources'), inheritedRes);
  }
}

function detachSharedResourcesIfNeeded(page: PDFPage, allPages: PDFPage[], doc: PDFDocument): void {
  const rawRes = page.node.get(PDFName.of('Resources'));
  if (!(rawRes instanceof PDFRef)) return;
  const shared = allPages.some(
    (other) => other !== page && other.node.get(PDFName.of('Resources')) === rawRes,
  );
  if (!shared) return;

  const origRes = doc.context.lookupMaybe(rawRes, PDFDict);
  if (!origRes) return;

  // Shallow-clone the Resources dictionary and its Font / XObject / ExtGState map dicts
  // while keeping every underlying font/image indirect PDFRef intact.
  const clonedRes = doc.context.obj({});
  for (const key of origRes.keys()) {
    const keyName = key.asString();
    const val = origRes.get(key);
    if (keyName === '/Font' || keyName === '/XObject' || keyName === '/ExtGState') {
      const subDict = origRes.lookupMaybe(key, PDFDict);
      if (subDict) {
        const clonedSub = doc.context.obj({});
        for (const subKey of subDict.keys()) {
          const subVal = subDict.get(subKey);
          if (subVal) clonedSub.set(subKey, subVal);
        }
        clonedRes.set(key, clonedSub);
        continue;
      }
    }
    if (val) clonedRes.set(key, val);
  }
  page.node.set(PDFName.of('Resources'), doc.context.register(clonedRes));
}

export async function applyEdits(file: UploadedFile, operations: EditOperations): Promise<OutputFile> {
  if (!Array.isArray(operations.pages) || operations.pages.length === 0) {
    throw new AppError('The editor did not receive any pages.');
  }
  if (operations.pages.length > 60) throw new AppError('A document can have at most 60 pages.');

  for (const rawAnn of operations.annotations ?? []) {
    const rawType = String((rawAnn as { type?: unknown })?.type ?? '').toLowerCase();
    if (rawType === 'redact' || rawType === 'blackout') {
      throw new AppError(
        'Redaction is disabled in the visual PDF editor because vector overlays do not remove underlying PDF content streams. Use /api/redact-pdf (Redact PDF) for permanent content removal.',
        400,
        'EDITOR_REDACTION_DISABLED',
      );
    }
    if (!ALLOWED_ANNOTATION_TYPES.has(rawType)) {
      throw new AppError('Unsupported editor annotation type.', 400, 'INVALID_ANNOTATION');
    }
    if (rawType === 'whiteout') {
      const c = (rawAnn as { color?: unknown }).color;
      if (typeof c === 'string') {
        const normalized = c.trim().toLowerCase();
        if (normalized && normalized !== '#ffffff' && normalized !== 'ffffff') {
          throw new AppError(
            'Blackout/colored redaction overlays are disabled in the visual PDF editor because underlying PDF text remains extractable. Use /api/redact-pdf for permanent content removal.',
            400,
            'EDITOR_REDACTION_DISABLED',
          );
        }
      }
    }
  }

  // Stage B & C: Bounded Document Integrity Preflight & Digital Signature Protection
  let document = await loadPdfForEditor(file);
  const preflight = inspectLoadedPdfDocument(document);

  if (!preflight.inspectionComplete || preflight.hasXfaForm || preflight.hasUnsupportedCollection) {
    throw new AppError(
      preflight.restrictions.warnings[0] ??
        'This PDF contains unsupported or unverified document structures and cannot be safely modified.',
      422,
      'UNSUPPORTED_PDF_STRUCTURE',
    );
  }

  if (
    preflight.hasDigitalSignature ||
    preflight.hasCertificationSignature ||
    preflight.hasByteRange ||
    preflight.hasFieldMdp
  ) {
    throw new AppError(
      'This PDF contains a cryptographic digital signature or certification (DocMDP/FieldMDP). Modifying it in the editor is blocked because saving changes would invalidate its cryptographic signature. Visual electronic signatures only add an image appearance, whereas cryptographic digital signatures seal document byte ranges.',
      409,
      'SIGNED_PDF_EDITING_UNSUPPORTED',
    );
  }

  // Stage F: Interactive Form Preservation (never silently flatten AcroForms)
  const hasFieldOverlayOps = (operations.annotations ?? []).some((ann) => ann.type === 'field');
  if (preflight.hasAcroForm && hasFieldOverlayOps) {
    throw new AppError(
      'Modifying interactive AcroForm field values in the visual editor is temporarily restricted so existing fillable forms, widgets, options, and appearance streams are never silently flattened. Unrelated annotations and overlays remain supported; use Flatten PDF only when permanent form flattening is explicitly intended.',
      409,
      'INTERACTIVE_FORM_EDITING_RESTRICTED',
    );
  }

  // Validate all requested page specs before mutating the in-memory document
  const sourcePageCount = document.getPageCount();
  const sourceIndices: number[] = [];
  let hasBlankInserts = false;

  for (const spec of operations.pages) {
    if (spec.source === null || spec.source === undefined) {
      hasBlankInserts = true;
      const width = spec.width === undefined ? 595.28 : Number(spec.width);
      const height = spec.height === undefined ? 841.89 : Number(spec.height);
      validatePageDimensionsPt(width, height);
    } else {
      const index = Number(spec.source);
      if (!Number.isInteger(index) || index < 0 || index >= sourcePageCount) {
        throw new AppError(`Page ${index + 1} no longer exists in the original document.`);
      }
      sourceIndices.push(index);
    }
  }

  const uniqueSourceSet = new Set(sourceIndices);
  const hasDeletions = uniqueSourceSet.size < sourcePageCount;
  const hasDuplicates = uniqueSourceSet.size < sourceIndices.length;
  const firstSeenOrder: number[] = [];
  const seenForOrder = new Set<number>();
  for (const idx of sourceIndices) {
    if (!seenForOrder.has(idx)) {
      seenForOrder.add(idx);
      firstSeenOrder.push(idx);
    }
  }
  const hasReorder = firstSeenOrder.some((val, i) => i > 0 && val < firstSeenOrder[i - 1]);

  // Stage E: Enforce structural page operation reference-integrity restrictions
  if (hasDeletions && !preflight.restrictions.canDeletePages) {
    const affected = describeBlockedStructures([
      [preflight.hasOutlines, 'Outlines/Bookmarks'],
      [preflight.hasNamedDestinations, 'Named Destinations'],
      [preflight.hasInternalLinkDestinations, 'Internal Hyperlinks'],
      [preflight.hasAcroForm, 'Interactive AcroForm Widgets'],
      [preflight.hasStructTree, 'Tagged Structure Tree (/StructTreeRoot)'],
      [preflight.hasPageLabels, 'Page Labels (/PageLabels)'],
      [preflight.hasIntegerDestinations, 'Indexed Destinations'],
    ]);
    throw new AppError(
      `Deleting pages is not supported for this document because it would invalidate cross-page references (${affected}).`,
      409,
      'STRUCTURAL_PAGE_OP_UNSUPPORTED',
    );
  }

  if (hasReorder && !preflight.restrictions.canReorderPages) {
    const affected = describeBlockedStructures([
      [preflight.hasStructTree, 'Tagged Structure Tree (/StructTreeRoot)'],
      [preflight.hasPageLabels, 'Page Labels (/PageLabels)'],
      [preflight.hasIntegerDestinations, 'Indexed Destinations'],
    ]);
    throw new AppError(
      `Reordering pages is not supported for this document because it would invalidate structural order or indexed references (${affected}).`,
      409,
      'STRUCTURAL_PAGE_OP_UNSUPPORTED',
    );
  }

  if (hasDuplicates && !preflight.restrictions.canDuplicatePages) {
    const affected = describeBlockedStructures([
      [preflight.hasAcroForm, 'Interactive AcroForm Widgets'],
      [preflight.hasStructTree, 'Tagged Structure Tree (/StructTreeRoot)'],
      [preflight.hasPageLabels, 'Page Labels (/PageLabels)'],
      [preflight.hasIntegerDestinations, 'Indexed Destinations'],
    ]);
    throw new AppError(
      `Duplicating pages is not supported for this document because it would corrupt widget or structure relationships (${affected}).`,
      409,
      'STRUCTURAL_PAGE_OP_UNSUPPORTED',
    );
  }

  if (hasBlankInserts && !preflight.restrictions.canInsertBlankPages) {
    const affected = describeBlockedStructures([
      [preflight.hasStructTree, 'Tagged Structure Tree (/StructTreeRoot)'],
      [preflight.hasPageLabels, 'Page Labels (/PageLabels)'],
      [preflight.hasIntegerDestinations, 'Indexed Destinations'],
    ]);
    throw new AppError(
      `Inserting blank pages is not supported for this document because it would invalidate structure or page-label numbering (${affected}).`,
      409,
      'STRUCTURAL_PAGE_OP_UNSUPPORTED',
    );
  }

  const genuineTextReplacements = Array.isArray(operations.genuineTextReplacements)
    ? operations.genuineTextReplacements
    : [];
  if (genuineTextReplacements.length > 0) {
    if (preflight.hasStructTree || preflight.hasMarkInfo || preflight.isMarkedContent) {
      throw new AppError(
        'Genuine text replacement is not supported for tagged or structurally marked PDFs in this stage.',
        422,
        'GENUINE_TEXT_TAGGED_UNSUPPORTED',
      );
    }
    // Source refs resolve to original document content streams. Applying before structural page ops is safe
    // for reorder/delete/insert, but duplication would clone already-replaced content and make per-duplicate
    // semantics ambiguous. Reject explicitly until per-logical-page mapping is implemented.
    const srcIndexes = operations.pages.map((p) => (p.source === null || p.source === undefined ? null : Number(p.source))).filter((v): v is number => v !== null);
    const uniqueSrc = new Set(srcIndexes);
    if (uniqueSrc.size < srcIndexes.length) {
      throw new AppError(
        'Genuine text replacement cannot be combined with page duplication in this stage because source refs resolve to the original document.',
        409,
        'GENUINE_TEXT_DUPLICATION_UNSUPPORTED',
      );
    }
    const { applyGenuineTextReplacements } = await import('./pdfTextContentStream.js');
    const replaced = await applyGenuineTextReplacements(file.buffer, genuineTextReplacements as any, {
      limits: { maxReplacementCommands: 50, maxReplacementTextLength: 512, maxPages: MAX_PDF_PAGES, maxContentStreamsPerDocument: 256, maxContentStreamsPerPage: 32 },
      deadlineEpochMs: Date.now() + Math.max(1000, config.jobTimeoutMs - 500),
    });
    document = await PDFDocument.load(replaced.bytes, { updateMetadata: false });
  }

  // Stage D: Non-Destructive In-Place Source Document Modification
  const isIdentityStructure = !hasDeletions && !hasDuplicates && !hasReorder && !hasBlankInserts;
  const originalPages = document.getPages().slice();
  const pageMap = new Map<string, PDFPage>();
  const orderedPages: PDFPage[] = [];

  if (isIdentityStructure) {
    for (let i = 0; i < operations.pages.length; i += 1) {
      const spec = operations.pages[i];
      const page = originalPages[i];
      orderedPages.push(page);
      if (spec.id) pageMap.set(spec.id, page);
    }
  } else {
    originalPages.forEach((p) => materializeInheritedPageAttributes(p));
    const consumedOriginal = new Set<number>();
    const assembled: PDFPage[] = [];

    for (const spec of operations.pages) {
      if (spec.source === null || spec.source === undefined) {
        const width = spec.width === undefined ? 595.28 : Number(spec.width);
        const height = spec.height === undefined ? 841.89 : Number(spec.height);
        const blankPage = PDFPage.create(document);
        blankPage.setSize(
          Math.min(2000, Math.max(50, width)),
          Math.min(2000, Math.max(50, height)),
        );
        assembled.push(blankPage);
      } else {
        const idx = Number(spec.source);
        if (!consumedOriginal.has(idx)) {
          consumedOriginal.add(idx);
          assembled.push(originalPages[idx]);
        } else {
          const [cloned] = await document.copyPages(document, [idx]);
          cloned.node.delete(PDFName.of('StructParents'));
          assembled.push(cloned);
        }
      }
    }

    while (document.getPageCount() > 0) {
      document.removePage(0);
    }
    for (let i = 0; i < assembled.length; i += 1) {
      document.insertPage(i, assembled[i]);
      orderedPages.push(assembled[i]);
      const spec = operations.pages[i];
      if (spec.id) pageMap.set(spec.id, assembled[i]);
    }
  }

  // Apply non-destructive page-level rotation and CropBox updates using canonical coordinate layer
  const pageCoordinateMeta = new Map<
    PDFPage,
    { activeBox: PdfBox; totalRotation: SupportedRotation; userUnit: number }
  >();

  for (let i = 0; i < operations.pages.length; i += 1) {
    const spec = operations.pages[i];
    const page = orderedPages[i];
    let intrinsicRotation: SupportedRotation;
    let extraRotation: SupportedRotation;
    let userUnit: number;
    let initialActiveBox: PdfBox;
    try {
      intrinsicRotation = parseSupportedRotation(page.getRotation().angle);
      extraRotation = parseSupportedRotation(spec.rotation ?? 0);
      userUnit = validateUserUnit(
        page.node.lookupMaybe(PDFName.of('UserUnit'), PDFNumber)?.asNumber(),
      );
      initialActiveBox = resolveActiveCropBox(page.getMediaBox(), page.getCropBox());
    } catch (err) {
      if (err instanceof CoordinateSpaceError) {
        throw new AppError(err.message, 422, 'UNSUPPORTED_COORDINATE_SPACE');
      }
      throw err;
    }

    const totalRotation = combineRotations(intrinsicRotation, extraRotation);
    if (extraRotation !== 0) {
      page.setRotation(degrees(totalRotation));
    }

    let finalActiveBox = initialActiveBox;
    if (spec.crop && spec.source !== null && spec.source !== undefined) {
      finalActiveBox = applyNestedViewCrop(initialActiveBox, normalizeCrop(spec.crop), totalRotation);
      page.setCropBox(
        finalActiveBox.x,
        finalActiveBox.y,
        finalActiveBox.width,
        finalActiveBox.height,
      );
    }

    pageCoordinateMeta.set(page, {
      activeBox: finalActiveBox,
      totalRotation,
      userUnit,
    });
  }

  // Isolate shared /Resources dictionaries on pages receiving new overlays so sibling pages stay untouched
  const annotatedPageIds = new Set((operations.annotations ?? []).map((a) => a.pageId));
  for (const pageId of annotatedPageIds) {
    const targetPage = pageMap.get(pageId);
    if (targetPage) {
      detachSharedResourcesIfNeeded(targetPage, orderedPages, document);
    }
  }

  const fonts = new Map<string, PDFFont>();
  for (const annotation of operations.annotations ?? []) {
    const page = pageMap.get(annotation.pageId);
    if (!page) continue;
    const coordMeta = pageCoordinateMeta.get(page) ?? {
      activeBox: resolveActiveCropBox(page.getMediaBox(), page.getCropBox()),
      totalRotation: parseSupportedRotation(page.getRotation().angle),
      userUnit: 1,
    };
    await drawAnnotation(
      page,
      document,
      orderedPages,
      fonts,
      annotation,
      coordMeta.activeBox,
      coordMeta.totalRotation,
      coordMeta.userUnit,
    );
  }

  return {
    name: `${baseName(file.originalname)}-edited.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(
      await document.save({
        useObjectStreams: true,
        updateFieldAppearances: false,
      }),
    ),
  };
}
