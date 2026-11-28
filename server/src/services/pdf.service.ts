import { PDFDocument, degrees } from 'pdf-lib';
import sharp from 'sharp';
import { AppError } from '../errors';
import { assert } from '../errors';
import { baseName, hasSignature, isImage } from '../utils/files';
import { parsePageSelection, parseRangeGroups } from '../utils/ranges';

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
    throw new AppError(`"${file.originalname}" is not a valid PDF file.`, 415);
  }
  try {
    return await PDFDocument.load(file.buffer);
  } catch {
    throw new AppError(
      `Could not read "${file.originalname}". It may be password-protected or corrupted.`,
      422,
    );
  }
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
  for (const file of files) {
    const source = await loadPdf(file);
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
  const document = await PDFDocument.create();

  for (const file of files) {
    assert(isImage(file.buffer), `"${file.originalname}" is not a supported image (JPEG, PNG or WebP).`, 415);

    const metadata = await sharp(file.buffer).metadata();
    const width = metadata.width ?? 0;
    const height = metadata.height ?? 0;
    assert(width > 0 && height > 0, `Could not read image "${file.originalname}".`, 422);

    const jpeg = await sharp(file.buffer)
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

    const page = document.addPage([
      contentWidth + options.margin * 2,
      contentHeight + options.margin * 2,
    ]);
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
