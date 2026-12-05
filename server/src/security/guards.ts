import zlib from 'node:zlib';
import sharp, { type Sharp, type SharpOptions } from 'sharp';
import { AppError } from '../errors';

// Hard safety caps against decompression & rendering bombs
export const MAX_IMAGE_PIXELS = 36_000_000; // 36 MP (~6000x6000 max)
export const MAX_CANVAS_DIMENSION = 4096; // Max 4096px side per rendered canvas
export const MAX_CANVAS_PIXELS = 12_582_912; // 12 MP (~4096x3072) per single canvas allocation
export const MAX_TOTAL_RENDER_PIXELS = 120_000_000; // 120 MP cumulative render budget per job
export const MAX_PDF_PAGE_PT = 5040; // 70 inches max page width/height in PDF points
export const MIN_PDF_PAGE_PT = 1; // Minimum valid PDF page dimension in points
export const MAX_PDF_PAGES = 300;

export const MAX_STREAM_DECOMPRESSED_BYTES = 32 * 1024 * 1024; // 32 MB per compressed stream
export const MAX_TOTAL_DECOMPRESSED_BYTES = 96 * 1024 * 1024; // 96 MB aggregate per document
export const MAX_EXTRACTED_TEXT_BYTES = 16 * 1024 * 1024; // 16 MB max extracted text buffer per document
export const MAX_SPLIT_OUTPUT_PAGES = 600; // Max aggregate pages copied across custom split ranges
export const MAX_XLSX_ROWS_PER_SHEET = 5_000; // Max spreadsheet rows rendered per sheet
export const MAX_XLSX_SHEETS = 30; // Max sheets rendered per workbook

export const MAX_ZIP_ENTRIES = 600;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 60 * 1024 * 1024; // 60 MB max expanded XML/media
export const MAX_ZIP_RATIO = 80;

export function safeSharp(
  input?: Buffer | Uint8Array,
  options?: SharpOptions,
): Sharp {
  return sharp(input, {
    limitInputPixels: MAX_IMAGE_PIXELS,
    sequentialRead: true,
    ...options,
  });
}

/**
 * Validates raw PDF page dimensions (e.g. MediaBox / Viewport at scale 1) BEFORE scaling or allocation.
 * Rejects non-finite, zero, negative, malformed, or excessive page dimensions.
 */
export function validatePageDimensionsPt(widthPt: unknown, heightPt: unknown): {
  widthPt: number;
  heightPt: number;
} {
  if (
    typeof widthPt !== 'number' ||
    typeof heightPt !== 'number' ||
    !Number.isFinite(widthPt) ||
    !Number.isFinite(heightPt) ||
    widthPt < MIN_PDF_PAGE_PT ||
    heightPt < MIN_PDF_PAGE_PT
  ) {
    throw new AppError(
      'Document page has malformed, zero, or negative dimensions.',
      422,
      'INVALID_PAGE_DIMENSIONS',
    );
  }
  if (widthPt > MAX_PDF_PAGE_PT || heightPt > MAX_PDF_PAGE_PT) {
    throw new AppError(
      `Document page dimensions exceed the maximum supported size (${MAX_PDF_PAGE_PT} pt).`,
      413,
      'PAGE_DIMENSIONS_EXCEEDED',
    );
  }
  return { widthPt, heightPt };
}

/**
 * Validates raw PDF view array [x0, y0, x1, y1] for finite bounds and valid positive box span.
 */
export function validatePdfViewBox(view: unknown): {
  x0: number;
  y0: number;
  widthPt: number;
  heightPt: number;
} {
  if (!Array.isArray(view) || view.length < 4) {
    throw new AppError(
      'Document page MediaBox/CropBox is missing or malformed.',
      422,
      'INVALID_PAGE_DIMENSIONS',
    );
  }
  const [x0, y0, x1, y1] = view.map(Number);
  if (
    !Number.isFinite(x0) ||
    !Number.isFinite(y0) ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y1)
  ) {
    throw new AppError(
      'Document page MediaBox contains non-finite coordinates.',
      422,
      'INVALID_PAGE_DIMENSIONS',
    );
  }
  const widthPt = x1 - x0;
  const heightPt = y1 - y0;
  validatePageDimensionsPt(widthPt, heightPt);
  return { x0, y0, widthPt, heightPt };
}

/**
 * Tracks cumulative canvas pixel allocations and processing deadline across a single document operation.
 */
export class RenderBudgetTracker {
  private renderedPixels = 0;
  private readonly deadlineMs: number;

  constructor(
    private readonly maxTotalPixels: number = MAX_TOTAL_RENDER_PIXELS,
    timeoutMs: number = 90_000,
  ) {
    const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 90_000;
    this.deadlineMs = Date.now() + safeTimeout;
  }

  assertWithinDeadline(): void {
    if (Date.now() > this.deadlineMs) {
      throw new AppError(
        'Processing timed out on this file. Try splitting or processing smaller batches.',
        408,
        'JOB_TIMEOUT',
      );
    }
  }

  reserveCanvas(rawWidth: unknown, rawHeight: unknown): { width: number; height: number } {
    this.assertWithinDeadline();
    const { width, height, pixels } = validateCanvasDimensions(rawWidth, rawHeight);
    if (this.renderedPixels + pixels > this.maxTotalPixels) {
      throw new AppError(
        'Document exceeds the maximum cumulative rendering pixel budget.',
        413,
        'RENDER_BUDGET_EXCEEDED',
      );
    }
    this.renderedPixels += pixels;
    return { width, height };
  }

  get totalPixels(): number {
    return this.renderedPixels;
  }
}

/**
 * Strictly validates target canvas pixel dimensions BEFORE allocating native memory.
 * Rejects malformed/negative/non-finite inputs (422) and oversized dimensions/pixel counts (413).
 */
export function validateCanvasDimensions(
  rawWidth: unknown,
  rawHeight: unknown,
): { width: number; height: number; pixels: number } {
  if (
    typeof rawWidth !== 'number' ||
    typeof rawHeight !== 'number' ||
    !Number.isFinite(rawWidth) ||
    !Number.isFinite(rawHeight) ||
    rawWidth <= 0 ||
    rawHeight <= 0
  ) {
    throw new AppError(
      'Invalid or non-positive canvas dimensions.',
      422,
      'INVALID_PAGE_DIMENSIONS',
    );
  }

  if (rawWidth > MAX_CANVAS_DIMENSION || rawHeight > MAX_CANVAS_DIMENSION) {
    throw new AppError(
      `Rendered page dimensions exceed the ${MAX_CANVAS_DIMENSION}px safety limit.`,
      413,
      'CANVAS_DIMENSIONS_EXCEEDED',
    );
  }

  const width = Math.max(1, Math.ceil(rawWidth));
  const height = Math.max(1, Math.ceil(rawHeight));
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || pixels <= 0 || pixels > MAX_CANVAS_PIXELS) {
    throw new AppError(
      'Rendered page pixel count exceeds the per-page memory safety limit.',
      413,
      'CANVAS_DIMENSIONS_EXCEEDED',
    );
  }

  return { width, height, pixels };
}

/**
 * Clamps valid user-uploaded raster image dimensions while rejecting malformed or bomb inputs.
 */
export function clampCanvasDimensions(
  width: number,
  height: number,
): { width: number; height: number; scaleFactor: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new AppError(
      'Image or page has invalid dimensions.',
      422,
      'INVALID_PAGE_DIMENSIONS',
    );
  }
  if (width * height > MAX_IMAGE_PIXELS * 4) {
    throw new AppError(
      'Dimensions exceed maximum supported pixel bounds.',
      413,
      'CANVAS_DIMENSIONS_EXCEEDED',
    );
  }
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const longest = Math.max(w, h);
  if (longest <= MAX_CANVAS_DIMENSION && w * h <= MAX_CANVAS_PIXELS) {
    return { width: w, height: h, scaleFactor: 1 };
  }
  const dimRatio = MAX_CANVAS_DIMENSION / longest;
  const pxRatio = Math.sqrt(MAX_CANVAS_PIXELS / (w * h));
  const ratio = Math.min(dimRatio, pxRatio);
  return {
    width: Math.max(1, Math.floor(w * ratio)),
    height: Math.max(1, Math.floor(h * ratio)),
    scaleFactor: ratio,
  };
}

/**
 * Tracks aggregate decompressed byte volume across multiple streams in one document.
 */
export class DecompressionBudgetTracker {
  private totalDecompressed = 0;

  constructor(private readonly maxTotalBytes: number = MAX_TOTAL_DECOMPRESSED_BYTES) {}

  charge(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes < 0) {
      throw new AppError('Invalid decompression byte count.', 422, 'INVALID_STREAM');
    }
    if (this.totalDecompressed + bytes > this.maxTotalBytes) {
      throw new AppError(
        'Aggregate decompressed stream data exceeds the document safety budget.',
        413,
        'DECOMPRESSION_LIMIT_EXCEEDED',
      );
    }
    this.totalDecompressed += bytes;
  }

  get bytesUsed(): number {
    return this.totalDecompressed;
  }
}

/**
 * Decompresses a zlib/FlateDecode stream incrementally, aborting BEFORE excessive output is allocated.
 */
export function inflateBounded(
  compressed: Uint8Array | Buffer,
  options?: {
    maxStreamBytes?: number;
    budget?: DecompressionBudgetTracker;
  },
): Promise<Buffer> {
  const maxStreamBytes = options?.maxStreamBytes ?? MAX_STREAM_DECOMPRESSED_BYTES;
  const budget = options?.budget;

  return new Promise<Buffer>((resolve, reject) => {
    const inflater = zlib.createInflate({ chunkSize: 64 * 1024 });
    const chunks: Buffer[] = [];
    let streamBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      chunks.length = 0;
      reject(err);
    };

    inflater.on('data', (chunk: Buffer) => {
      if (settled) return;
      streamBytes += chunk.length;
      if (streamBytes > maxStreamBytes) {
        fail(
          new AppError(
            `Decompressed PDF stream exceeds the ${Math.round(maxStreamBytes / (1024 * 1024))} MB limit.`,
            413,
            'DECOMPRESSION_LIMIT_EXCEEDED',
          ),
        );
        return;
      }
      try {
        budget?.charge(chunk.length);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      chunks.push(chunk);
    });

    inflater.on('error', () => {
      fail(new AppError('Corrupted or invalid compressed PDF stream.', 422, 'INVALID_STREAM'));
    });

    inflater.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, streamBytes));
    });

    inflater.end(Buffer.from(compressed));
  });
}

/**
 * Inspects ZIP Central Directory headers (used by .docx, .xlsx, .pptx) before handing
 * buffers to XML/Office parsers to block ZIP bombs and Billion-Laughs expansion attacks.
 */
export function assertSafeZipArchive(buffer: Buffer): void {
  if (
    buffer.length < 22 ||
    buffer[0] !== 0x50 ||
    buffer[1] !== 0x4b
  ) {
    throw new AppError('Uploaded file is not a valid Office OpenXML archive.', 415, 'INVALID_ARCHIVE');
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65_557);
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset < 0) {
    throw new AppError('Uploaded Office archive has a corrupted central directory.', 422, 'INVALID_ARCHIVE');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new AppError(
      `Office archive contains too many embedded entries (${totalEntries} > ${MAX_ZIP_ENTRIES}).`,
      413,
      'ARCHIVE_BOMB_DETECTED',
    );
  }

  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset > buffer.length || cdSize > buffer.length - cdOffset) {
    throw new AppError('Office archive has an out-of-bounds central directory.', 422, 'INVALID_ARCHIVE');
  }

  let offset = cdOffset;
  const end = cdOffset + cdSize;
  let totalUncompressed = 0;
  let parsedEntries = 0;

  while (offset + 46 <= end && parsedEntries < totalEntries) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const fileNameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);

    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) {
      throw new AppError('ZIP64 oversized Office archives are not accepted.', 413, 'ARCHIVE_BOMB_DETECTED');
    }

    if (uncompressedSize > MAX_ZIP_UNCOMPRESSED_BYTES - totalUncompressed) {
      throw new AppError(
        `Office archive expands beyond the ${Math.round(MAX_ZIP_UNCOMPRESSED_BYTES / (1024 * 1024))} MB safety limit.`,
        413,
        'ARCHIVE_BOMB_DETECTED',
      );
    }
    totalUncompressed += uncompressedSize;

    if (compressedSize === 0 && uncompressedSize > 0) {
      throw new AppError('Office archive entry has invalid zero compressed size.', 422, 'INVALID_ARCHIVE');
    }

    if (compressedSize > 0 && uncompressedSize > 1024 * 1024) {
      const ratio = uncompressedSize / compressedSize;
      if (ratio > MAX_ZIP_RATIO) {
        throw new AppError(
          'Office archive has a suspicious compression ratio and was blocked.',
          413,
          'ARCHIVE_BOMB_DETECTED',
        );
      }
    }

    const step = 46 + fileNameLen + extraLen + commentLen;
    if (step <= 0 || offset > end - step) break;
    offset += step;
    parsedEntries += 1;
  }
}
