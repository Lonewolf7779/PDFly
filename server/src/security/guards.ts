import sharp, { type Sharp, type SharpOptions } from 'sharp';
import { AppError } from '../errors';

// Hard safety caps against decompression bombs (PNG gigapixel bombs, poster MediaBox OOMs, DOCX/XLSX zip bombs)
export const MAX_IMAGE_PIXELS = 36_000_000; // 36 MP (~6000x6000 max)
export const MAX_CANVAS_DIMENSION = 4096; // Max 4096px side per rendered canvas (~64 MB RGBA cap)
export const MAX_PDF_PAGES = 300;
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

export function clampCanvasDimensions(
  width: number,
  height: number,
): { width: number; height: number; scaleFactor: number } {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const longest = Math.max(w, h);
  if (longest <= MAX_CANVAS_DIMENSION) {
    return { width: w, height: h, scaleFactor: 1 };
  }
  const ratio = MAX_CANVAS_DIMENSION / longest;
  return {
    width: Math.max(1, Math.floor(w * ratio)),
    height: Math.max(1, Math.floor(h * ratio)),
    scaleFactor: ratio,
  };
}

/**
 * Inspects ZIP Central Directory headers (used by .docx, .xlsx, .pptx) before handing
 * buffers to XML/Office parsers to block ZIP bombs and Billion-Laughs expansion attacks.
 */
export function assertSafeZipArchive(buffer: Buffer, label = 'Office document'): void {
  if (
    buffer.length < 22 ||
    buffer[0] !== 0x50 ||
    buffer[1] !== 0x4b
  ) {
    throw new AppError(`"${label}" is not a valid Office OpenXML archive.`, 415);
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 near end of buffer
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
    throw new AppError(`"${label}" has a corrupted archive directory.`, 422);
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new AppError(
      `"${label}" contains too many embedded entries (${totalEntries} > ${MAX_ZIP_ENTRIES}).`,
      413,
      'ARCHIVE_BOMB_DETECTED',
    );
  }

  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buffer.length) {
    throw new AppError(`"${label}" has an invalid archive central directory.`, 422);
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

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new AppError(
        `"${label}" expands beyond the ${Math.round(MAX_ZIP_UNCOMPRESSED_BYTES / (1024 * 1024))} MB safety limit.`,
        413,
        'ARCHIVE_BOMB_DETECTED',
      );
    }

    if (compressedSize > 0 && uncompressedSize > 1024 * 1024) {
      const ratio = uncompressedSize / compressedSize;
      if (ratio > MAX_ZIP_RATIO) {
        throw new AppError(
          `"${label}" has a suspicious compression ratio (${Math.round(ratio)}:1) and was blocked.`,
          413,
          'ARCHIVE_BOMB_DETECTED',
        );
      }
    }

    offset += 46 + fileNameLen + extraLen + commentLen;
    parsedEntries += 1;
  }
}
