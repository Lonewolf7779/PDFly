import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import { config } from '../config';
import { AppError, assert } from '../errors';
import {
  MAX_EXTRACTED_TEXT_BYTES,
  MAX_PDF_PAGES,
  MAX_SPLIT_OUTPUT_PAGES,
  RenderBudgetTracker,
  safeSharp,
  validatePageDimensionsPt,
  validatePdfViewBox,
} from '../security/guards';
import { baseName, hasSignature, isImage } from '../utils/files';
import {
  parseOrderedPageSelection,
  parsePageSelection,
  parseRangeGroups,
} from '../utils/ranges';
import { zipFiles } from '../utils/zip';
import {
  createPdfCanvasFactory,
  drawSafeText,
  getPdfjs,
  parseHexColor,
  removeFormWidgets,
} from './editor.service';

export type UploadedFile = {
  originalname: string;
  buffer: Buffer;
  mimetype: string;
};

export type OutputFile = {
  name: string;
  data: Buffer;
  mime: string;
};

const PDF_MIME = 'application/pdf';

export async function loadPdf(file: UploadedFile): Promise<PDFDocument> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(file.buffer);
  } catch {
    throw new AppError(
      'Could not read this PDF document. It may be password-protected or corrupted.',
      422,
      'UNREADABLE_PDF',
    );
  }
  let pageCount = 0;
  try {
    pageCount = doc.getPageCount();
  } catch {
    throw new AppError('Could not read pages in this PDF document. It may be corrupted.', 422, 'CORRUPT_PDF');
  }
  if (pageCount === 0) {
    throw new AppError('This PDF document contains no readable pages or is corrupted.', 422, 'EMPTY_PDF');
  }
  if (pageCount > MAX_PDF_PAGES) {
    throw new AppError(`PDFs with more than ${MAX_PDF_PAGES} pages are not supported.`, 413, 'TOO_MANY_PAGES');
  }
  for (let i = 0; i < pageCount; i += 1) {
    const media = doc.getPage(i).getMediaBox();
    validatePageDimensionsPt(media.width, media.height);
  }
  return doc;
}

async function finish(name: string, document: PDFDocument): Promise<OutputFile> {
  return {
    name,
    mime: PDF_MIME,
    data: Buffer.from(await document.save({ useObjectStreams: true })),
  };
}

export async function mergePdfs(files: UploadedFile[]): Promise<OutputFile> {
  assert(files.length >= 2, 'Select at least two PDF files to merge.');

  const merged = await PDFDocument.create();
  let totalPages = 0;
  for (const file of files) {
    const source = await loadPdf(file);
    totalPages += source.getPageCount();
    if (totalPages > MAX_PDF_PAGES) {
      throw new AppError(
        `Combined PDF cannot exceed ${MAX_PDF_PAGES} total pages.`,
        413,
        'TOO_MANY_PAGES',
      );
    }
    const copied = await merged.copyPages(source, source.getPageIndices());
    copied.forEach((page) => merged.addPage(page));
  }
  merged.setTitle('Merged with PDFly');
  merged.setProducer('PDFly');

  return finish(`${baseName(files[0].originalname)}-merged.pdf`, merged);
}

export async function splitPdf(
  file: UploadedFile,
  options: { mode: 'pages' | 'ranges'; selection: string },
): Promise<OutputFile[]> {
  const source = await loadPdf(file);
  const total = source.getPageCount();
  const name = baseName(file.originalname);

  const groups =
    options.mode === 'ranges'
      ? parseRangeGroups(options.selection, total)
      : parsePageSelection(options.selection || `1-${total}`, total).map((page) => [page]);

  if (groups.length > MAX_PDF_PAGES) {
    throw new AppError(`Split cannot produce more than ${MAX_PDF_PAGES} output files.`, 413, 'TOO_MANY_PAGES');
  }
  const totalRequestedPages = groups.reduce((sum, g) => sum + g.length, 0);
  if (totalRequestedPages > MAX_SPLIT_OUTPUT_PAGES) {
    throw new AppError(
      `Split selection expands beyond the ${MAX_SPLIT_OUTPUT_PAGES}-page safety budget.`,
      413,
      'TOO_MANY_PAGES',
    );
  }

  const results: OutputFile[] = [];
  for (const group of groups) {
    const document = await PDFDocument.create();
    const copied = await document.copyPages(source, group);
    copied.forEach((page) => document.addPage(page));
    const label = group.map((page) => page + 1).join('-');
    results.push(await finish(`${name}-pages-${label}.pdf`, document));
  }
  return results;
}

export async function removePagesPdf(
  file: UploadedFile,
  options: { selection: string },
): Promise<OutputFile> {
  const source = await loadPdf(file);
  const total = source.getPageCount();
  if (!options.selection.trim()) {
    throw new AppError('Enter the page numbers you want to remove (for example: 2, 4-5).');
  }
  const toRemove = new Set(parsePageSelection(options.selection, total));
  const remaining = source.getPageIndices().filter((index) => !toRemove.has(index));
  if (remaining.length === 0) {
    throw new AppError('Cannot remove every page from the PDF. Keep at least one page.');
  }

  const document = await PDFDocument.create();
  const copied = await document.copyPages(source, remaining);
  copied.forEach((page) => document.addPage(page));
  document.setTitle('Edited with PDFly');
  document.setProducer('PDFly');
  return finish(`${baseName(file.originalname)}-cleaned.pdf`, document);
}

export async function extractPagesPdf(
  file: UploadedFile,
  options: { selection: string },
): Promise<OutputFile> {
  const source = await loadPdf(file);
  const total = source.getPageCount();
  const indices = options.selection.trim()
    ? parseOrderedPageSelection(options.selection, total)
    : source.getPageIndices();

  const document = await PDFDocument.create();
  const copied = await document.copyPages(source, indices);
  copied.forEach((page) => document.addPage(page));
  document.setTitle('Extracted with PDFly');
  document.setProducer('PDFly');
  return finish(`${baseName(file.originalname)}-extracted.pdf`, document);
}

export async function rotatePdf(
  file: UploadedFile,
  options: { degrees: 90 | 180 | 270; selection: string },
): Promise<OutputFile> {
  const document = await loadPdf(file);
  const indices = options.selection.trim()
    ? parsePageSelection(options.selection, document.getPageCount())
    : document.getPageIndices();

  for (const index of indices) {
    const page = document.getPage(index);
    page.setRotation(degrees((page.getRotation().angle + options.degrees) % 360));
  }

  return finish(`${baseName(file.originalname)}-rotated.pdf`, document);
}

export type ImageOptions = {
  pageSize: 'fit' | 'a4' | 'letter';
  orientation: 'auto' | 'portrait' | 'landscape';
  margin: number;
  quality: number;
};

const PAGE_SIZES = {
  a4: [595.28, 841.89] as const,
  letter: [612, 792] as const,
};

export async function imagesToPdf(files: UploadedFile[], options: ImageOptions): Promise<OutputFile> {
  assert(files.length >= 1, 'Select at least one image.');
  if (files.length > MAX_PDF_PAGES) {
    throw new AppError(`Cannot combine more than ${MAX_PDF_PAGES} images.`, 413, 'TOO_MANY_PAGES');
  }
  const renderBudget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);
  const document = await PDFDocument.create();

  for (const file of files) {
    renderBudget.assertWithinDeadline();
    assert(isImage(file.buffer), 'Uploaded file is not a supported image (JPEG, PNG or WebP).', 415);

    const metadata = await safeSharp(file.buffer).metadata();
    const width = metadata.width ?? 0;
    const height = metadata.height ?? 0;
    assert(width > 0 && height > 0, 'Could not decode uploaded image dimensions.', 422);
    if (renderBudget.totalPixels + width * height > 240_000_000) {
      throw new AppError(
        'Aggregate uploaded image resolution exceeds the per-job memory budget.',
        413,
        'RENDER_BUDGET_EXCEEDED',
      );
    }
    // Account image decode pixels against render budget
    renderBudget.reserveCanvas(Math.min(4096, width), Math.min(3072, Math.max(1, Math.round((height * Math.min(4096, width)) / width))));

    const jpeg = await safeSharp(file.buffer)
      .rotate()
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: options.quality, mozjpeg: true })
      .toBuffer();
    const image = await document.embedJpg(jpeg);

    let contentWidth: number;
    let contentHeight: number;
    if (options.pageSize === 'fit') {
      contentWidth = width * 0.75;
      contentHeight = height * 0.75;
    } else {
      const [shortSide, longSide] = PAGE_SIZES[options.pageSize];
      const landscape =
        options.orientation === 'landscape' ||
        (options.orientation === 'auto' && width > height);
      contentWidth = landscape ? longSide : shortSide;
      contentHeight = landscape ? shortSide : longSide;
    }

    if (options.orientation === 'landscape' && options.pageSize === 'fit' && contentHeight > contentWidth) {
      [contentWidth, contentHeight] = [contentHeight, contentWidth];
    }
    if (options.orientation === 'portrait' && contentWidth > contentHeight) {
      [contentWidth, contentHeight] = [contentHeight, contentWidth];
    }

    const pageW = contentWidth + options.margin * 2;
    const pageH = contentHeight + options.margin * 2;
    validatePageDimensionsPt(pageW, pageH);
    const page = document.addPage([pageW, pageH]);
    const scale = Math.min(contentWidth / image.width, contentHeight / image.height);
    const drawWidth = image.width * scale;
    const drawHeight = image.height * scale;

    page.drawImage(image, {
      x: options.margin + (contentWidth - drawWidth) / 2,
      y: options.margin + (contentHeight - drawHeight) / 2,
      width: drawWidth,
      height: drawHeight,
    });
  }

  document.setTitle('Created with PDFly');
  document.setProducer('PDFly');
  return finish(`${baseName(files[0].originalname)}-images.pdf`, document);
}

export type PdfToImagesOptions = {
  format: 'jpg' | 'png';
  dpi: number;
  quality: number;
  selection: string;
};

export async function pdfToImages(
  file: UploadedFile,
  options: PdfToImagesOptions,
): Promise<OutputFile> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }
  const renderBudget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);
  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory(renderBudget);

  let document;
  try {
    document = await pdfjs.getDocument({
      data: new Uint8Array(file.buffer),
      canvasFactory: factory,
      useSystemFonts: true,
      disableFontFace: false,
    }).promise;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      'Could not read this PDF document. It may be password-protected or corrupted.',
      422,
      'UNREADABLE_PDF',
    );
  }

  if (document.numPages === 0) throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');
  if (document.numPages > MAX_PDF_PAGES) {
    throw new AppError(`PDFs with more than ${MAX_PDF_PAGES} pages are not supported.`, 413, 'TOO_MANY_PAGES');
  }

  const indices = options.selection.trim()
    ? parsePageSelection(options.selection, document.numPages)
    : Array.from({ length: document.numPages }, (_, index) => index);

  if (indices.length > 100) {
    throw new AppError('Convert at most 100 pages per job.', 413, 'TOO_MANY_PAGES');
  }

  const scale = options.dpi / 72;
  const stem = baseName(file.originalname);
  const rendered: OutputFile[] = [];

  for (const index of indices) {
    const page = await document.getPage(index + 1);
    validatePdfViewBox(page.view);
    const viewport = page.getViewport({ scale });
    const dims = renderBudget.reserveCanvas(viewport.width, viewport.height);
    const canvas = createCanvas(dims.width, dims.height);
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({
      canvasContext: context,
      viewport,
      canvasFactory: factory,
      background: '#ffffff',
    }).promise;

    const rawPng = canvas.toBuffer('image/png');
    if (options.format === 'png') {
      rendered.push({
        name: `${stem}-page-${index + 1}.png`,
        mime: 'image/png',
        data: await safeSharp(rawPng).png({ compressionLevel: 8 }).toBuffer(),
      });
    } else {
      rendered.push({
        name: `${stem}-page-${index + 1}.jpg`,
        mime: 'image/jpeg',
        data: await safeSharp(rawPng)
          .flatten({ background: '#ffffff' })
          .jpeg({ quality: options.quality, mozjpeg: true })
          .toBuffer(),
      });
    }
  }

  if (rendered.length === 1) return rendered[0];

  return {
    name: `${stem}-${options.format}-images.zip`,
    mime: 'application/zip',
    data: await zipFiles(rendered),
  };
}

export type WatermarkOptions = {
  text: string;
  position: 'diagonal' | 'center' | 'top' | 'bottom' | 'tile';
  opacity: number;
  fontSize: number;
  color: string;
  selection: string;
};

export async function watermarkPdf(
  file: UploadedFile,
  options: WatermarkOptions,
): Promise<OutputFile> {
  const text = options.text.trim();
  assert(Boolean(text), 'Enter watermark text.');

  const document = await loadPdf(file);
  const indices = options.selection.trim()
    ? parsePageSelection(options.selection, document.getPageCount())
    : document.getPageIndices();

  const font = await document.embedFont(StandardFonts.HelveticaBold);
  const fonts = new Map([[ 'helvetica-bold', font ]]);
  const color = parseHexColor(options.color);
  const opacity = Math.min(1, Math.max(0.05, options.opacity / 100));

  let encodable = true;
  try {
    font.encodeText(text);
  } catch {
    encodable = false;
  }

  for (const index of indices) {
    const page = document.getPage(index);
    const { width, height } = page.getSize();
    const size = Math.min(Math.max(12, options.fontSize), Math.min(width, height) * 0.35);
    const textWidth = encodable ? font.widthOfTextAtSize(text, size) : text.length * size * 0.58;

    if (!encodable) {
      await drawSafeText(page, document, fonts, text, Math.max(20, (width - textWidth) / 2), height / 2, {
        color: options.color,
        fontSize: size,
        font: 'helvetica-bold',
        opacity,
        maxWidth: width - 40,
      });
      continue;
    }

    if (options.position === 'tile') {
      const stepX = Math.max(180, textWidth * 1.45);
      const stepY = Math.max(140, size * 4);
      for (let y = -height * 0.2; y < height * 1.2; y += stepY) {
        for (let x = -width * 0.2; x < width * 1.2; x += stepX) {
          page.drawText(text, {
            x,
            y,
            size: Math.max(14, size * 0.65),
            font,
            color,
            opacity,
            rotate: degrees(35),
          });
        }
      }
      continue;
    }

    if (options.position === 'diagonal') {
      const rad = (45 * Math.PI) / 180;
      const centerX = width / 2 - (textWidth * Math.cos(rad)) / 2 + (size * Math.sin(rad)) / 3;
      const centerY = height / 2 - (textWidth * Math.sin(rad)) / 2 - (size * Math.cos(rad)) / 3;
      page.drawText(text, {
        x: centerX,
        y: centerY,
        size,
        font,
        color,
        opacity,
        rotate: degrees(45),
      });
      continue;
    }

    const x = Math.max(16, (width - textWidth) / 2);
    const y =
      options.position === 'top'
        ? height - size - 32
        : options.position === 'bottom'
          ? 32
          : (height - size) / 2;

    page.drawText(text, { x, y, size, font, color, opacity });
  }

  document.setProducer('PDFly');
  return finish(`${baseName(file.originalname)}-watermarked.pdf`, document);
}

export type PageNumbersOptions = {
  position:
    | 'bottom-center'
    | 'bottom-right'
    | 'bottom-left'
    | 'top-center'
    | 'top-right'
    | 'top-left';
  format: 'number' | 'page-x' | 'x-of-y' | 'page-x-of-y';
  startFrom: number;
  fontSize: number;
  margin: number;
  selection: string;
};

function formatPageLabel(
  format: PageNumbersOptions['format'],
  current: number,
  total: number,
): string {
  switch (format) {
    case 'page-x':
      return `Page ${current}`;
    case 'x-of-y':
      return `${current} / ${total}`;
    case 'page-x-of-y':
      return `Page ${current} of ${total}`;
    default:
      return `${current}`;
  }
}

export async function addPageNumbers(
  file: UploadedFile,
  options: PageNumbersOptions,
): Promise<OutputFile> {
  const document = await loadPdf(file);
  const totalPages = document.getPageCount();
  const indices = options.selection.trim()
    ? parsePageSelection(options.selection, totalPages)
    : document.getPageIndices();

  const font = await document.embedFont(StandardFonts.Helvetica);
  const color = parseHexColor('#334155');
  const displayTotal = totalPages + (options.startFrom - 1);

  indices.forEach((pageIndex, sequenceIndex) => {
    const page = document.getPage(pageIndex);
    const { width, height } = page.getSize();
    const numberValue = options.selection.trim()
      ? options.startFrom + sequenceIndex
      : options.startFrom + pageIndex;
    const label = formatPageLabel(options.format, numberValue, displayTotal);
    const labelWidth = font.widthOfTextAtSize(label, options.fontSize);

    const isTop = options.position.startsWith('top-');
    const align = options.position.split('-')[1] as 'left' | 'center' | 'right';
    const x =
      align === 'left'
        ? options.margin
        : align === 'right'
          ? Math.max(options.margin, width - labelWidth - options.margin)
          : Math.max(options.margin, (width - labelWidth) / 2);
    const y = isTop
      ? Math.max(options.margin, height - options.margin - options.fontSize)
      : options.margin;

    page.drawText(label, {
      x,
      y,
      size: options.fontSize,
      font,
      color,
    });
  });

  document.setProducer('PDFly');
  return finish(`${baseName(file.originalname)}-numbered.pdf`, document);
}

export type FlattenOptions = {
  mode: 'forms' | 'raster';
  grayscale: boolean;
  dpi: number;
};

export async function flattenPdf(
  file: UploadedFile,
  options: FlattenOptions,
): Promise<OutputFile> {
  if (options.mode === 'forms' && !options.grayscale) {
    const document = await loadPdf(file);
    try {
      document.getForm().flatten();
    } catch {
      /* PDF may have no AcroForm dictionary */
    }
    for (const page of document.getPages()) {
      removeFormWidgets(page);
    }
    document.setProducer('PDFly');
    return finish(`${baseName(file.originalname)}-flattened.pdf`, document);
  }

  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }
  const renderBudget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);
  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory(renderBudget);
  let source;
  try {
    source = await pdfjs.getDocument({
      data: new Uint8Array(file.buffer),
      canvasFactory: factory,
      useSystemFonts: true,
      disableFontFace: false,
    }).promise;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      'Could not read this PDF document. It may be password-protected or corrupted.',
      422,
      'UNREADABLE_PDF',
    );
  }

  if (source.numPages === 0) throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');
  if (source.numPages > 80) throw new AppError('Raster flatten supports up to 80 pages per PDF.', 413, 'TOO_MANY_PAGES');

  const out = await PDFDocument.create();
  const scale = options.dpi / 72;

  for (let pageNum = 1; pageNum <= source.numPages; pageNum += 1) {
    const page = await source.getPage(pageNum);
    validatePdfViewBox(page.view);
    const ptViewport = page.getViewport({ scale: 1 });
    const renderViewport = page.getViewport({ scale });
    const dims = renderBudget.reserveCanvas(renderViewport.width, renderViewport.height);
    const canvas = createCanvas(dims.width, dims.height);
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({
      canvasContext: context,
      viewport: renderViewport,
      canvasFactory: factory,
      background: '#ffffff',
    }).promise;

    let pipeline = safeSharp(canvas.toBuffer('image/png')).flatten({ background: '#ffffff' });
    if (options.grayscale) pipeline = pipeline.grayscale();
    const jpg = await pipeline.jpeg({ quality: 82, mozjpeg: true }).toBuffer();
    const embedded = await out.embedJpg(jpg);
    const outPage = out.addPage([ptViewport.width, ptViewport.height]);
    outPage.drawImage(embedded, {
      x: 0,
      y: 0,
      width: ptViewport.width,
      height: ptViewport.height,
    });
  }

  out.setTitle('Flattened with PDFly');
  out.setProducer('PDFly');
  const suffix = options.grayscale ? 'grayscale' : 'flattened';
  return finish(`${baseName(file.originalname)}-${suffix}.pdf`, out);
}

export type CropMarginsOptions = {
  top: number;
  right: number;
  bottom: number;
  left: number;
  selection: string;
};

export async function cropPdfMargins(
  file: UploadedFile,
  options: CropMarginsOptions,
): Promise<OutputFile> {
  const document = await loadPdf(file);
  const indices = options.selection.trim()
    ? parsePageSelection(options.selection, document.getPageCount())
    : document.getPageIndices();

  for (const index of indices) {
    const page = document.getPage(index);
    const media = page.getMediaBox();
    const newWidth = media.width - options.left - options.right;
    const newHeight = media.height - options.top - options.bottom;
    if (newWidth < 36 || newHeight < 36) {
      throw new AppError('Crop margins are too large for this page size.');
    }
    page.setCropBox(
      media.x + options.left,
      media.y + options.bottom,
      newWidth,
      newHeight,
    );
  }

  document.setProducer('PDFly');
  return finish(`${baseName(file.originalname)}-cropped.pdf`, document);
}

export type HeaderFooterOptions = {
  headerText: string;
  footerText: string;
  align: 'left' | 'center' | 'right';
  fontSize: number;
  margin: number;
  selection: string;
};

export async function addHeaderFooterPdf(
  file: UploadedFile,
  options: HeaderFooterOptions,
): Promise<OutputFile> {
  if (!options.headerText.trim() && !options.footerText.trim()) {
    throw new AppError('Enter header text, footer text, or both.');
  }
  const document = await loadPdf(file);
  const total = document.getPageCount();
  const indices = options.selection.trim()
    ? parsePageSelection(options.selection, total)
    : document.getPageIndices();

  const font = await document.embedFont(StandardFonts.Helvetica);
  const fonts = new Map([[StandardFonts.Helvetica, font]]);
  const today = new Date().toISOString().slice(0, 10);

  const expand = (tpl: string, pageNumber: number) =>
    tpl
      .replace(/\{page\}/gi, String(pageNumber))
      .replace(/\{total\}/gi, String(total))
      .replace(/\{date\}/gi, today);

  for (const pageIndex of indices) {
    const page = document.getPage(pageIndex);
    const { width, height } = page.getSize();
    const pageNumber = pageIndex + 1;

    const slots: { raw: string; y: number }[] = [
      { raw: options.headerText.trim(), y: Math.max(options.margin, height - options.margin - options.fontSize) },
      { raw: options.footerText.trim(), y: options.margin },
    ];

    for (const slot of slots) {
      if (!slot.raw) continue;
      const rendered = expand(slot.raw, pageNumber);
      let estWidth = rendered.length * options.fontSize * 0.52;
      try {
        estWidth = font.widthOfTextAtSize(rendered, options.fontSize);
      } catch {
        /* Unicode fallback */
      }
      const x =
        options.align === 'left'
          ? options.margin
          : options.align === 'right'
            ? Math.max(options.margin, width - estWidth - options.margin)
            : Math.max(options.margin, (width - estWidth) / 2);

      await drawSafeText(page, document, fonts, rendered, x, slot.y, {
        color: '#334155',
        fontSize: options.fontSize,
        font: 'helvetica',
        maxWidth: Math.max(40, width - options.margin * 2),
      });
    }
  }

  document.setProducer('PDFly');
  return finish(`${baseName(file.originalname)}-header-footer.pdf`, document);
}

export async function pdfToText(
  file: UploadedFile,
  options: { selection: string },
): Promise<OutputFile> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }
  const budget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);
  const pdfjs = await getPdfjs();
  let source;
  try {
    source = await pdfjs.getDocument({
      data: new Uint8Array(file.buffer),
      useSystemFonts: true,
    }).promise;
  } catch {
    throw new AppError(
      'Could not read this PDF document. It may be password-protected or corrupted.',
      422,
      'UNREADABLE_PDF',
    );
  }
  try {
    if (source.numPages === 0) throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');
    if (source.numPages > MAX_PDF_PAGES) {
      throw new AppError(`PDFs with more than ${MAX_PDF_PAGES} pages are not supported.`, 413, 'TOO_MANY_PAGES');
    }

    const indices = options.selection.trim()
      ? parsePageSelection(options.selection, source.numPages)
      : Array.from({ length: source.numPages }, (_, index) => index);

    const sections: string[] = [];
    let totalBytes = 0;
    for (const index of indices) {
      budget.assertWithinDeadline();
      const page = await source.getPage(index + 1);
      validatePdfViewBox(page.view);
      const content = await page.getTextContent();
      let lastY: number | null = null;
      const chunks: string[] = [];
      for (const item of content.items) {
        if (!item || typeof item.str !== 'string') continue;
        totalBytes += Buffer.byteLength(item.str, 'utf8');
        if (totalBytes > MAX_EXTRACTED_TEXT_BYTES) {
          throw new AppError(
            'Extracted text exceeds the maximum supported size.',
            413,
            'TEXT_LIMIT_EXCEEDED',
          );
        }
        const y = Array.isArray(item.transform) ? Number(item.transform[5]) : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
          chunks.push('\n');
        } else if (chunks.length > 0 && !chunks[chunks.length - 1].endsWith('\n') && !chunks[chunks.length - 1].endsWith(' ')) {
          chunks.push(' ');
        }
        chunks.push(item.str);
        if (y !== null) lastY = y;
      }
      sections.push(`--- Page ${index + 1} ---\n${chunks.join('').trim()}`);
    }

    const textOutput = sections.join('\n\n') + '\n';
    return {
      name: `${baseName(file.originalname)}-extracted.txt`,
      mime: 'text/plain; charset=utf-8',
      data: Buffer.from(textOutput, 'utf8'),
    };
  } finally {
    await source.destroy?.().catch(() => undefined);
  }
}

export type MetadataOptions = {
  stripAll: boolean;
  title: string;
  author: string;
  subject: string;
  keywords: string;
};

export async function editMetadataPdf(
  file: UploadedFile,
  options: MetadataOptions,
): Promise<OutputFile> {
  const document = await loadPdf(file);
  if (options.stripAll) {
    document.setTitle('');
    document.setAuthor('');
    document.setSubject('');
    document.setKeywords([]);
    document.setCreator('');
    document.setProducer('');
  } else {
    if (options.title) document.setTitle(options.title);
    if (options.author) document.setAuthor(options.author);
    if (options.subject) document.setSubject(options.subject);
    if (options.keywords) {
      document.setKeywords(
        options.keywords
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      );
    }
    document.setProducer('PDFly');
  }
  return finish(`${baseName(file.originalname)}-metadata.pdf`, document);
}
