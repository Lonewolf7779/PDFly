import { PDFArray, PDFDict, PDFDocument, PDFName, PDFPage, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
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
};

export type Point = { x: number; y: number };

export type Annotation =
  | { type: 'text'; pageId: string; x: number; y: number; text: string; color: string; fontSize: number; font: string }
  | { type: 'highlight'; pageId: string; x: number; y: number; width: number; height: number; color: string }
  | { type: 'rect'; pageId: string; x: number; y: number; width: number; height: number; color: string; widthPt: number }
  | { type: 'arrow'; pageId: string; x1: number; y1: number; x2: number; y2: number; color: string; widthPt: number }
  | { type: 'pen'; pageId: string; points: Point[]; color: string; widthPt: number }
  | { type: 'field'; pageId: string; x: number; y: number; width: number; height: number; value: string; color: string; fontSize: number; font?: string; checkbox?: boolean; name?: string };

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
};

type LoadedPdfjs = any;

let pdfjsPromise: Promise<LoadedPdfjs> | null = null;

function getPdfjs(): Promise<LoadedPdfjs> {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs').then((module) => {
      globalThis.Path2D = Path2D as never;
      globalThis.ImageData = ImageData as never;
      return module;
    });
  }
  return pdfjsPromise;
}

function clamp(value: number, minimum = 0, maximum = 1): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function checkboxValue(value: unknown): string {
  const normalized = String(value ?? '').toLowerCase().replace(/^\//, '');
  return ['yes', 'on', 'true', '1', 'x'].includes(normalized) ? 'X' : '';
}

function removeFormWidgets(page: PDFPage): void {
  const entry = page.node.get(PDFName.of('Annots'));
  if (!entry) return;
  const annotations = entry instanceof PDFArray ? entry : page.node.context.lookup(entry, PDFArray);
  if (!annotations || !(annotations instanceof PDFArray)) return;
  for (let index = annotations.size() - 1; index >= 0; index -= 1) {
    const entry = annotations.get(index);
    const dict = entry instanceof PDFDict ? entry : page.node.context.lookup(entry, PDFDict);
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
  const pdfjs = await getPdfjs();
  const factory = {
    create(width: number, height: number) {
      const canvas = createCanvas(width, height);
      return { canvas, context: canvas.getContext('2d') };
    },
    destroy(entry: { canvas: { width: number; height: number } }) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    },
  };

  let document: LoadedPdfjs;
  try {
    document = await pdfjs.getDocument({
      data: new Uint8Array(file.buffer),
      canvasFactory: factory,
      useSystemFonts: true,
      disableFontFace: false,
    }).promise;
  } catch {
    throw new AppError('Could not render this PDF. It may be password-protected or corrupted.', 422);
  }

  if (document.numPages === 0) throw new AppError('This PDF has no pages.', 422);

  const requested: PageSpec[] = options.pages?.length
    ? options.pages
    : Array.from({ length: document.numPages }, (_, index) => ({ id: `p${index}`, source: index }));

  if (requested.length > 30) throw new AppError('Render at most 30 pages at a time.');

  const results: RenderedPage[] = [];
  const scale = options.dpi / 72;

  for (const spec of requested) {
    const source = Number(spec.source);
    if (!Number.isInteger(source) || source < 0 || source >= document.numPages) {
      throw new AppError(`Page ${source + 1} does not exist in this document.`);
    }

    const page = await document.getPage(source + 1);
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, viewport, canvasFactory: factory, background: '#ffffff' }).promise;

    const view = page.view as [number, number, number, number];
    const crop = normalizeCrop(spec.crop);
    const cropLeft = Math.round(crop.x * canvas.width);
    const cropTop = Math.round(crop.y * canvas.height);
    const cropWidth = Math.min(canvas.width - cropLeft, Math.max(1, Math.round(crop.width * canvas.width)));
    const cropHeight = Math.min(canvas.height - cropTop, Math.max(1, Math.round(crop.height * canvas.height)));

    let png = canvas.toBuffer('image/png');
    if (crop.x > 0 || crop.y > 0 || crop.width < 1 || crop.height < 1) {
      png = await sharp(png).extract({ left: cropLeft, top: cropTop, width: cropWidth, height: cropHeight }).png().toBuffer();
    }

    const viewWidth = view[2] - view[0];
    const viewHeight = view[3] - view[1];
    const cropX = view[0] + crop.x * viewWidth;
    const cropY = view[1] + (1 - crop.y - crop.height) * viewHeight;
    const cropPtWidth = crop.width * viewWidth;
    const cropPtHeight = crop.height * viewHeight;

    const rawAnnotations = await page.getAnnotations({ intent: 'display' });
    const fields: FormField[] = rawAnnotations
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

    results.push({
      id: spec.id,
      source,
      image: `data:image/png;base64,${png.toString('base64')}`,
      width: cropWidth,
      height: cropHeight,
      pageWidthPt: cropPtWidth,
      pageHeightPt: cropPtHeight,
      fields,
    });
  }

  return results;
}

function parseColor(hex: string) {
  const normalized = /^#?[0-9a-f]{6}$/i.test(hex) ? hex.replace('#', '') : '4f46e5';
  const red = parseInt(normalized.slice(0, 2), 16) / 255;
  const green = parseInt(normalized.slice(2, 4), 16) / 255;
  const blue = parseInt(normalized.slice(4, 6), 16) / 255;
  return rgb(red, green, blue);
}

function fontFor(name: string): StandardFonts {
  switch (name) {
    case 'times':
      return StandardFonts.TimesRoman;
    case 'times-italic':
      return StandardFonts.TimesRomanItalic;
    case 'courier':
      return StandardFonts.Courier;
    case 'helvetica-bold':
      return StandardFonts.HelveticaBold;
    default:
      return StandardFonts.Helvetica;
  }
}

function toPoint(nx: number, ny: number, box: { x: number; y: number; width: number; height: number }) {
  return {
    x: box.x + clamp(nx, -0.5, 1.5) * box.width,
    y: box.y + (1 - clamp(ny, -0.5, 1.5)) * box.height,
  };
}

async function drawText(
  page: PDFPage,
  document: PDFDocument,
  fonts: Map<string, PDFFont>,
  text: string,
  x: number,
  y: number,
  options: { color: string; fontSize: number; font: string; maxWidth?: number },
): Promise<void> {
  const key = options.font;
  let font = fonts.get(key);
  if (!font) {
    font = await document.embedFont(fontFor(key));
    fonts.set(key, font);
  }
  let size = Math.max(4, options.fontSize);
  if (options.maxWidth) {
    const longest = text.split('\n').reduce((max, line) => Math.max(max, font.widthOfTextAtSize(line, size)), 0);
    if (longest > options.maxWidth) size = Math.max(4, size * (options.maxWidth / longest));
  }
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    page.drawText(line, {
      x,
      y: y - index * size * 1.25,
      size,
      font,
      color: parseColor(options.color),
    });
  });
}

async function drawAnnotation(
  page: PDFPage,
  document: PDFDocument,
  fonts: Map<string, PDFFont>,
  annotation: Annotation,
): Promise<void> {
  const box = page.getCropBox();
  const color = parseColor(annotation.color);

  if (annotation.type === 'text') {
    const start = toPoint(annotation.x, annotation.y, box);
    await drawText(page, document, fonts, annotation.text, start.x, start.y, {
      color: annotation.color,
      fontSize: annotation.fontSize,
      font: annotation.font,
    });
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
    await drawText(page, document, fonts, annotation.value, topLeft.x + 3, topLeft.y - height * 0.75, {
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
      opacity: 0.35,
    });
    return;
  }

  if (annotation.type === 'rect') {
    const topLeft = toPoint(annotation.x, annotation.y, box);
    page.drawRectangle({
      x: topLeft.x,
      y: topLeft.y - box.height * annotation.height,
      width: box.width * annotation.width,
      height: box.height * annotation.height,
      borderColor: color,
      borderWidth: annotation.widthPt,
      opacity: 1,
    });
    return;
  }

  if (annotation.type === 'arrow') {
    const start = toPoint(annotation.x1, annotation.y1, box);
    const end = toPoint(annotation.x2, annotation.y2, box);
    const thickness = annotation.widthPt;
    page.drawLine({ start, end, thickness, color });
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
    });
    page.drawLine({
      start: end,
      end: {
        x: end.x - headLength * Math.cos(angle + wing),
        y: end.y - headLength * Math.sin(angle + wing),
      },
      thickness,
      color,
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
    if (spec.id) pageMap.set(spec.id, page);
  }

  const fonts = new Map<string, PDFFont>();
  for (const annotation of operations.annotations ?? []) {
    const page = pageMap.get(annotation.pageId);
    if (!page) continue;
    await drawAnnotation(page, document, fonts, annotation);
  }

  document.setTitle('Edited with PDFly');
  document.setProducer('PDFly');
  return {
    name: `${baseName(file.originalname)}-edited.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await document.save({ useObjectStreams: true })),
  };
}
