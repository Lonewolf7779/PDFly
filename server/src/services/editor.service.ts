import path from 'node:path';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFString,
  StandardFonts,
  degrees,
  rgb,
  type PDFFont,
} from 'pdf-lib';
import sharp from 'sharp';
import { createCanvas, ImageData, Path2D } from '@napi-rs/canvas';
import { AppError } from '../errors';
import { baseName } from '../utils/files';
import { loadPdf, type OutputFile, type UploadedFile } from './pdf.service';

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

export type EditOperations = {
  pages: PageSpec[];
  annotations?: Annotation[];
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

export function createPdfCanvasFactory() {
  return {
    create(width: number, height: number) {
      const canvas = createCanvas(Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height)));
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

function normalizeRotation(rotation?: number): 0 | 90 | 180 | 270 {
  const normalized = (((Math.round((rotation ?? 0) / 90) * 90) % 360) + 360) % 360;
  if (normalized === 90 || normalized === 180 || normalized === 270) return normalized;
  return 0;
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

function mapFontFamily(rawFamily: string): 'helvetica' | 'times' | 'courier' {
  const lower = rawFamily.toLowerCase();
  if (lower.includes('mono') || lower.includes('courier') || lower.includes('consol')) return 'courier';
  if (lower.includes('serif') && !lower.includes('sans')) return 'times';
  if (lower.includes('times') || lower.includes('georgia') || lower.includes('garamond')) return 'times';
  return 'helvetica';
}

function extractPageTextBlocks(
  textContent: LoadedPdfjs,
  cropX: number,
  cropY: number,
  cropPtWidth: number,
  cropPtHeight: number,
  pageId: string,
): ExistingTextBlock[] {
  type RawSpan = {
    text: string;
    tx: number;
    ty: number;
    width: number;
    fontSize: number;
    font: 'helvetica' | 'times' | 'courier';
  };

  const styles = (textContent?.styles ?? {}) as Record<string, { fontFamily?: string }>;
  const rawItems = Array.isArray(textContent?.items) ? textContent.items : [];
  const spans: RawSpan[] = [];

  for (const item of rawItems) {
    if (!item || typeof item.str !== 'string' || !Array.isArray(item.transform)) continue;
    if (!item.str.trim()) continue;
    const [, b, , d, tx, ty] = item.transform.map(Number);
    const fontSize = Math.max(6, Math.min(96, Math.round(Math.hypot(b || 0, d || 12) * 10) / 10));
    const widthPt = Math.max(fontSize * 0.4, Number(item.width) || item.str.length * fontSize * 0.52);
    const style = styles[String(item.fontName ?? '')];
    const font = mapFontFamily(style?.fontFamily ?? String(item.fontName ?? ''));
    spans.push({ text: item.str, tx, ty, width: widthPt, fontSize, font });
  }

  // Merge adjacent spans on the same horizontal baseline into clean Sejda-like text lines
  const merged: RawSpan[] = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(span.ty - prev.ty) <= Math.max(2, prev.fontSize * 0.25) &&
      span.tx >= prev.tx - 2 &&
      span.tx - (prev.tx + prev.width) <= prev.fontSize * 1.8
    ) {
      const gap = span.tx - (prev.tx + prev.width);
      const joiner = gap > prev.fontSize * 0.22 && !prev.text.endsWith(' ') && !span.text.startsWith(' ') ? ' ' : '';
      prev.text = `${prev.text}${joiner}${span.text}`;
      prev.width = Math.max(prev.width, span.tx + span.width - prev.tx);
      prev.fontSize = Math.round(((prev.fontSize + span.fontSize) / 2) * 10) / 10;
    } else {
      merged.push({ ...span });
    }
  }

  const blocks: ExistingTextBlock[] = [];
  merged.slice(0, 250).forEach((line, index) => {
    const nx = (line.tx - cropX) / cropPtWidth;
    const ny = 1 - (line.ty - cropY) / cropPtHeight;
    if (nx < -0.05 || nx > 1.02 || ny < -0.02 || ny > 1.05) return;

    const padPt = Math.max(1.5, line.fontSize * 0.12);
    const boxX = clamp((line.tx - padPt - cropX) / cropPtWidth);
    const boxY = clamp(1 - (line.ty + line.fontSize * 0.9 - cropY) / cropPtHeight);
    const boxWidth = clamp((line.width + padPt * 2) / cropPtWidth, 0.012, 1 - boxX);
    const boxHeight = clamp((line.fontSize * 1.18) / cropPtHeight, 0.012, 1 - boxY);

    blocks.push({
      id: `tb-${pageId}-${index}`,
      text: line.text,
      x: clamp(nx, 0, 0.99),
      y: clamp(ny, 0.01, 0.995),
      boxX,
      boxY,
      boxWidth,
      boxHeight,
      fontSize: line.fontSize,
      font: line.font,
    });
  });

  return blocks;
}

export async function renderPages(
  file: UploadedFile,
  options: { dpi: number; pages?: PageSpec[] },
): Promise<RenderedPage[]> {
  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory();

  let document: LoadedPdfjs;
  try {
    document = await pdfjs.getDocument(pdfjsDocParams(file.buffer, { canvasFactory: factory })).promise;
  } catch {
    throw new AppError('Could not render this PDF. It may be password-protected or corrupted.', 422);
  }

  if (document.numPages === 0) throw new AppError('This PDF has no pages.', 422);

  const requested: PageSpec[] = options.pages?.length
    ? options.pages
    : Array.from({ length: Math.min(document.numPages, 60) }, (_, index) => ({
        id: `p${index}`,
        source: index,
      }));

  if (requested.length > 60) throw new AppError('Render at most 60 pages at a time.');

  const results: RenderedPage[] = [];
  const scale = options.dpi / 72;

  for (const spec of requested) {
    const source = Number(spec.source);
    if (!Number.isInteger(source) || source < 0 || source >= document.numPages) {
      throw new AppError(`Page ${source + 1} does not exist in this document.`);
    }

    const page = await document.getPage(source + 1);
    const extraRotation = normalizeRotation(spec.rotation);
    const totalRotation = ((page.rotate || 0) + extraRotation) % 360;
    const viewport = page.getViewport({ scale, rotation: totalRotation });
    const baseViewport = page.getViewport({ scale: 1, rotation: totalRotation });
    const canvas = createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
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
      png = await sharp(png).extract({ left: cropLeft, top: cropTop, width: cropWidth, height: cropHeight }).png().toBuffer();
    }

    const view = page.view as [number, number, number, number];
    const viewWidth = baseViewport.width;
    const viewHeight = baseViewport.height;
    const cropPtWidth = crop.width * viewWidth;
    const cropPtHeight = crop.height * viewHeight;

    let fields: FormField[] = [];
    let textBlocks: ExistingTextBlock[] = [];
    if (totalRotation === 0) {
      const cropX = view[0] + crop.x * (view[2] - view[0]);
      const cropY = view[1] + (1 - crop.y - crop.height) * (view[3] - view[1]);
      const [rawAnnotations, textContent] = await Promise.all([
        page.getAnnotations({ intent: 'display' }),
        page.getTextContent(),
      ]);
      fields = rawAnnotations
        .filter((annotation: LoadedPdfjs) => Boolean(annotation.fieldName) && Array.isArray(annotation.rect))
        .map((annotation: LoadedPdfjs) => {
          const rect = annotation.rect as [number, number, number, number];
          const absoluteWidth = rect[2] - rect[0];
          const absoluteHeight = rect[3] - rect[1];
          return {
            name: String(annotation.fieldName),
            type: annotation.subtype === '/Btn' ? 'checkbox' : 'text',
            value: checkboxValue(annotation.fieldValue),
            x: clamp((rect[0] - cropX) / cropPtWidth),
            y: clamp(1 - (rect[3] - cropY) / cropPtHeight),
            width: clamp(absoluteWidth / cropPtWidth, 0.01, 1),
            height: clamp(absoluteHeight / cropPtHeight, 0.01, 1),
          };
        });
      textBlocks = extractPageTextBlocks(textContent, cropX, cropY, cropPtWidth, cropPtHeight, spec.id);
    }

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
): Promise<void> {
  if (!line.trim()) return;
  const scale = 3;
  const pxSize = Math.max(12, Math.round(size * scale));
  const measureCanvas = createCanvas(16, 16);
  const measureCtx = measureCanvas.getContext('2d');
  const fontSpec = cssFontSpec(pxSize, fontName, bold, italic);
  measureCtx.font = fontSpec;
  const metrics = measureCtx.measureText(line);
  const canvasW = Math.max(8, Math.ceil(metrics.width + pxSize * 0.5));
  const canvasH = Math.max(8, Math.ceil(pxSize * 1.6));

  const canvas = createCanvas(canvasW, canvasH);
  const ctx = canvas.getContext('2d');
  ctx.font = fontSpec;
  ctx.fillStyle = /^#[0-9a-f]{6}$/i.test(colorHex) ? colorHex : '#000000';
  ctx.textBaseline = 'alphabetic';
  const baselinePx = Math.round(pxSize * 1.1);
  ctx.fillText(line, 0, baselinePx);

  const embedded = await document.embedPng(canvas.toBuffer('image/png'));
  const drawW = canvasW / scale;
  const drawH = canvasH / scale;
  const descentOffset = (canvasH - baselinePx) / scale;
  page.drawImage(embedded, {
    x,
    y: baselineY - descentOffset,
    width: drawW,
    height: drawH,
    opacity,
  });
}

function toPoint(nx: number, ny: number, box: { x: number; y: number; width: number; height: number }) {
  return {
    x: box.x + clamp(nx, -0.5, 1.5) * box.width,
    y: box.y + (1 - clamp(ny, -0.5, 1.5)) * box.height,
  };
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
  },
): Promise<void> {
  const stdFont = resolveStandardFont(options.font, options.bold, options.italic);
  let font = fonts.get(stdFont);
  if (!font) {
    font = await document.embedFont(stdFont);
    fonts.set(stdFont, font);
  }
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
    const lineY = y - index * size * 1.25;
    if (canEncodeWithFont(font, line)) {
      page.drawText(line, {
        x,
        y: lineY,
        size,
        font,
        color: parseHexColor(options.color),
        opacity: options.opacity,
      });
    } else {
      await drawUnicodeLineAsImage(
        page,
        document,
        line,
        x,
        lineY,
        size,
        options.color,
        options.font,
        options.bold,
        options.italic,
        options.opacity ?? 1,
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
): void {
  const box = page.getCropBox();
  const topLeft = toPoint(annotation.x, annotation.y, box);
  const w = box.width * clamp(annotation.width, 0.01, 1);
  const h = box.height * clamp(annotation.height, 0.01, 1);
  const rectArray = document.context.obj([
    PDFNumber.of(topLeft.x),
    PDFNumber.of(topLeft.y - h),
    PDFNumber.of(topLeft.x + w),
    PDFNumber.of(topLeft.y),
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
  const existing = page.node.lookup(PDFName.of('Annots'), PDFArray);
  if (existing instanceof PDFArray) {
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
): Promise<void> {
  const box = page.getCropBox();

  if (annotation.type === 'link') {
    attachLinkAnnotation(page, document, allPages, annotation);
    return;
  }

  if (annotation.type === 'whiteout') {
    const topLeft = toPoint(annotation.x, annotation.y, box);
    const fill = parseHexColor(annotation.color ?? '#ffffff');
    page.drawRectangle({
      x: topLeft.x,
      y: topLeft.y - box.height * annotation.height,
      width: box.width * annotation.width,
      height: box.height * annotation.height,
      color: fill,
      opacity: 1,
    });
    return;
  }

  if (annotation.type === 'image') {
    const topLeft = toPoint(annotation.x, annotation.y, box);
    const width = Math.max(4, box.width * clamp(annotation.width, 0.01, 1));
    const height = Math.max(4, box.height * clamp(annotation.height, 0.01, 1));
    const { buffer, mime } = await decodeDataUrlBuffer(annotation.dataUrl);
    const embedded = mime === 'image/jpeg' || mime === 'image/jpg'
      ? await document.embedJpg(buffer)
      : await document.embedPng(
          mime === 'image/png' ? buffer : await sharp(buffer).png().toBuffer(),
        );
    page.drawImage(embedded, {
      x: topLeft.x,
      y: topLeft.y - height,
      width,
      height,
      opacity: annotation.opacity ?? 1,
    });
    return;
  }

  const color = parseHexColor(annotation.color);

  if (annotation.type === 'text') {
    if (annotation.mask) {
      const maskTopLeft = toPoint(annotation.mask.x, annotation.mask.y, box);
      page.drawRectangle({
        x: maskTopLeft.x,
        y: maskTopLeft.y - box.height * annotation.mask.height,
        width: box.width * annotation.mask.width,
        height: box.height * annotation.mask.height,
        color: parseHexColor(annotation.backgroundColor || '#ffffff'),
        opacity: 1,
      });
    } else if (annotation.backgroundColor) {
      const lines = annotation.text.split('\n');
      const longest = Math.max(...lines.map((line) => line.length), 1);
      const estW = longest * annotation.fontSize * 0.56 + 6;
      const estH = ((lines.length - 1) * 1.25 + 1.18) * annotation.fontSize;
      const start = toPoint(annotation.x, annotation.y, box);
      page.drawRectangle({
        x: start.x - 3,
        y: start.y - estH + annotation.fontSize * 0.88,
        width: estW,
        height: estH,
        color: parseHexColor(annotation.backgroundColor),
        opacity: annotation.opacity ?? 1,
      });
    }
    if (!annotation.text.trim()) return;
    const start = toPoint(annotation.x, annotation.y, box);
    await drawSafeText(page, document, fonts, annotation.text, start.x, start.y, {
      color: annotation.color,
      fontSize: annotation.fontSize,
      font: annotation.font,
      bold: annotation.bold,
      italic: annotation.italic,
      opacity: annotation.opacity,
    });
    return;
  }

  if (annotation.type === 'symbol') {
    const center = toPoint(annotation.x, annotation.y, box);
    const s = Math.max(6, annotation.sizePt);
    const stroke = Math.max(1.6, s * 0.16);
    if (annotation.symbol === 'dot') {
      page.drawCircle({ x: center.x, y: center.y, size: s * 0.35, color });
      return;
    }
    if (annotation.symbol === 'cross') {
      const half = s * 0.42;
      page.drawLine({
        start: { x: center.x - half, y: center.y - half },
        end: { x: center.x + half, y: center.y + half },
        thickness: stroke,
        color,
      });
      page.drawLine({
        start: { x: center.x - half, y: center.y + half },
        end: { x: center.x + half, y: center.y - half },
        thickness: stroke,
        color,
      });
      return;
    }
    // Checkmark
    page.drawLine({
      start: { x: center.x - s * 0.42, y: center.y - s * 0.02 },
      end: { x: center.x - s * 0.1, y: center.y - s * 0.36 },
      thickness: stroke,
      color,
    });
    page.drawLine({
      start: { x: center.x - s * 0.1, y: center.y - s * 0.36 },
      end: { x: center.x + s * 0.48, y: center.y + s * 0.38 },
      thickness: stroke,
      color,
    });
    return;
  }

  if (annotation.type === 'stamp') {
    const topLeft = toPoint(annotation.x, annotation.y, box);
    const w = box.width * annotation.width;
    const h = box.height * annotation.height;
    const opacity = annotation.opacity ?? 0.88;
    page.drawRectangle({
      x: topLeft.x,
      y: topLeft.y - h,
      width: w,
      height: h,
      borderColor: color,
      borderWidth: 2.2,
      color,
      opacity: opacity * 0.08,
      borderOpacity: opacity,
    });
    const font = await document.embedFont(StandardFonts.HelveticaBold);
    fonts.set(StandardFonts.HelveticaBold, font);
    const label = annotation.label.toUpperCase();
    let fontSize = Math.max(8, h * 0.48);
    if (canEncodeWithFont(font, label)) {
      const measured = font.widthOfTextAtSize(label, fontSize);
      if (measured > w * 0.86) fontSize = Math.max(7, fontSize * ((w * 0.86) / measured));
      const finalW = font.widthOfTextAtSize(label, fontSize);
      page.drawText(label, {
        x: topLeft.x + (w - finalW) / 2,
        y: topLeft.y - h + (h - fontSize * 0.75) / 2,
        size: fontSize,
        font,
        color,
        opacity,
      });
    } else {
      await drawSafeText(page, document, fonts, label, topLeft.x + 6, topLeft.y - h * 0.68, {
        color: annotation.color,
        fontSize,
        font: 'helvetica-bold',
        bold: true,
        maxWidth: Math.max(12, w - 12),
        opacity,
      });
    }
    return;
  }

  if (annotation.type === 'note') {
    const topLeft = toPoint(annotation.x, annotation.y, box);
    const w = box.width * annotation.width;
    const h = box.height * annotation.height;
    page.drawRectangle({
      x: topLeft.x,
      y: topLeft.y - h,
      width: w,
      height: h,
      color: parseHexColor('#fef9c3'),
      borderColor: color,
      borderWidth: 1.4,
      opacity: 0.96,
    });
    if (annotation.text.trim()) {
      await drawSafeText(page, document, fonts, annotation.text, topLeft.x + 6, topLeft.y - 15, {
        color: '#1e293b',
        fontSize: 10,
        font: 'helvetica',
        maxWidth: Math.max(16, w - 12),
      });
    }
    return;
  }

  if (annotation.type === 'field') {
    const topLeft = toPoint(annotation.x, annotation.y, box);
    const width = box.width * annotation.width;
    const height = box.height * annotation.height;
    if (annotation.checkbox) {
      if (annotation.value) {
        const size = Math.min(width, height) * 0.8;
        page.drawText('X', {
          x: topLeft.x + (width - size) / 2,
          y: topLeft.y - height + (height - size) / 2,
          size,
          font: await document.embedFont(StandardFonts.HelveticaBold),
          color,
        });
      }
      return;
    }
    if (!annotation.value) return;
    await drawSafeText(page, document, fonts, annotation.value, topLeft.x + 3, topLeft.y - height * 0.75, {
      color: annotation.color,
      fontSize: annotation.fontSize,
      font: annotation.font ?? 'helvetica',
      maxWidth: Math.max(10, width - 6),
    });
    return;
  }

  if (annotation.type === 'highlight') {
    const topLeft = toPoint(annotation.x, annotation.y, box);
    page.drawRectangle({
      x: topLeft.x,
      y: topLeft.y - box.height * annotation.height,
      width: box.width * annotation.width,
      height: box.height * annotation.height,
      color,
      opacity: annotation.opacity ?? 0.36,
    });
    return;
  }

  if (annotation.type === 'underline' || annotation.type === 'strikethrough') {
    const topLeft = toPoint(annotation.x, annotation.y, box);
    const w = box.width * annotation.width;
    const h = box.height * annotation.height;
    const lineY = annotation.type === 'underline' ? topLeft.y - h : topLeft.y - h * 0.5;
    page.drawLine({
      start: { x: topLeft.x, y: lineY },
      end: { x: topLeft.x + w, y: lineY },
      thickness: Math.max(1.5, h * 0.12),
      color,
    });
    return;
  }

  if (annotation.type === 'rect') {
    const topLeft = toPoint(annotation.x, annotation.y, box);
    const opacity = annotation.opacity ?? 1;
    page.drawRectangle({
      x: topLeft.x,
      y: topLeft.y - box.height * annotation.height,
      width: box.width * annotation.width,
      height: box.height * annotation.height,
      borderColor: color,
      borderWidth: annotation.widthPt,
      borderOpacity: opacity,
      ...(annotation.fillColor
        ? { color: parseHexColor(annotation.fillColor), opacity: opacity * 0.35 }
        : {}),
    });
    return;
  }

  if (annotation.type === 'ellipse') {
    const topLeft = toPoint(annotation.x, annotation.y, box);
    const w = box.width * annotation.width;
    const h = box.height * annotation.height;
    const opacity = annotation.opacity ?? 1;
    page.drawEllipse({
      x: topLeft.x + w / 2,
      y: topLeft.y - h / 2,
      xScale: w / 2,
      yScale: h / 2,
      borderColor: color,
      borderWidth: annotation.widthPt,
      borderOpacity: opacity,
      ...(annotation.fillColor
        ? { color: parseHexColor(annotation.fillColor), opacity: opacity * 0.35 }
        : {}),
    });
    return;
  }

  if (annotation.type === 'line') {
    const start = toPoint(annotation.x1, annotation.y1, box);
    const end = toPoint(annotation.x2, annotation.y2, box);
    page.drawLine({
      start,
      end,
      thickness: annotation.widthPt,
      color,
      opacity: annotation.opacity ?? 1,
    });
    return;
  }

  if (annotation.type === 'arrow') {
    const start = toPoint(annotation.x1, annotation.y1, box);
    const end = toPoint(annotation.x2, annotation.y2, box);
    const thickness = annotation.widthPt;
    const opacity = annotation.opacity ?? 1;
    page.drawLine({ start, end, thickness, color, opacity });
    const angle = Math.atan2(end.y - start.y, end.x - start.x);
    const headLength = Math.max(6, thickness * 4);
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
      start: toPoint(annotation.points[index - 1].x, annotation.points[index - 1].y, box),
      end: toPoint(annotation.points[index].x, annotation.points[index].y, box),
      thickness: annotation.widthPt,
      color,
      opacity: annotation.opacity ?? 1,
    });
  }
}

export async function applyEdits(file: UploadedFile, operations: EditOperations): Promise<OutputFile> {
  if (!Array.isArray(operations.pages) || operations.pages.length === 0) {
    throw new AppError('The editor did not receive any pages.');
  }
  if (operations.pages.length > 60) throw new AppError('A document can have at most 60 pages.');

  const source = await loadPdf(file);
  const document = await PDFDocument.create();
  const pageMap = new Map<string, PDFPage>();
  const orderedPages: PDFPage[] = [];

  for (const spec of operations.pages) {
    let page: PDFPage;
    if (spec.source === null || spec.source === undefined) {
      const width = Number(spec.width) || 595.28;
      const height = Number(spec.height) || 841.89;
      page = document.addPage([Math.min(2000, Math.max(50, width)), Math.min(2000, Math.max(50, height))]);
    } else {
      const index = Number(spec.source);
      if (!Number.isInteger(index) || index < 0 || index >= source.getPageCount()) {
        throw new AppError(`Page ${index + 1} no longer exists in the original document.`);
      }
      const copied = await document.copyPages(source, [index]);
      page = copied[0];
      document.addPage(page);
    }

    const extraRotation = normalizeRotation(spec.rotation);
    if (extraRotation !== 0) {
      page.setRotation(degrees((page.getRotation().angle + extraRotation) % 360));
    }

    if (spec.crop && spec.source !== null && spec.source !== undefined) {
      const media = page.getMediaBox();
      const crop = normalizeCrop(spec.crop);
      page.setCropBox(
        media.x + crop.x * media.width,
        media.y + (1 - crop.y - crop.height) * media.height,
        crop.width * media.width,
        crop.height * media.height,
      );
    }
    removeFormWidgets(page);
    orderedPages.push(page);
    if (spec.id) pageMap.set(spec.id, page);
  }

  const fonts = new Map<string, PDFFont>();
  for (const annotation of operations.annotations ?? []) {
    const page = pageMap.get(annotation.pageId);
    if (!page) continue;
    await drawAnnotation(page, document, orderedPages, fonts, annotation);
  }

  document.setTitle('Edited with PDFly');
  document.setProducer('PDFly');
  return {
    name: `${baseName(file.originalname)}-edited.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await document.save({ useObjectStreams: true })),
  };
}
