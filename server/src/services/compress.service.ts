import zlib from 'node:zlib';
import { PDFDict, PDFName, PDFRawStream } from 'pdf-lib';
import sharp from 'sharp';
import { loadPdf, type UploadedFile } from './pdf.service';

export type CompressionLevel = 'light' | 'balanced' | 'strong';

const PRESETS: Record<CompressionLevel, { quality: number; maxDimension: number }> = {
  light: { quality: 85, maxDimension: 4000 },
  balanced: { quality: 70, maxDimension: 2500 },
  strong: { quality: 50, maxDimension: 1600 },
};

function paeth(left: number, above: number, upperLeft: number): number {
  const prediction = left + above - upperLeft;
  const distanceLeft = Math.abs(prediction - left);
  const distanceAbove = Math.abs(prediction - above);
  const distanceUpperLeft = Math.abs(prediction - upperLeft);
  if (distanceLeft <= distanceAbove && distanceLeft <= distanceUpperLeft) return left;
  return distanceAbove <= distanceUpperLeft ? above : upperLeft;
}

function undoPngPredictor(
  data: Buffer,
  width: number,
  height: number,
  channels: number,
): Buffer {
  const bytesPerPixel = channels;
  const rowLength = width * channels;
  const output = Buffer.alloc(rowLength * height);
  let offset = 0;

  for (let row = 0; row < height; row += 1) {
    const filter = data[offset];
    offset += 1;
    const encoded = data.subarray(offset, offset + rowLength);
    offset += rowLength;
    const current = output.subarray(row * rowLength, (row + 1) * rowLength);
    const previous = row > 0
      ? output.subarray((row - 1) * rowLength, row * rowLength)
      : Buffer.alloc(rowLength);

    for (let column = 0; column < rowLength; column += 1) {
      const left = column >= bytesPerPixel ? current[column - bytesPerPixel] : 0;
      const above = previous[column];
      const upperLeft = column >= bytesPerPixel ? previous[column - bytesPerPixel] : 0;
      let value = encoded[column];

      if (filter === 1) value = value + left;
      else if (filter === 2) value = value + above;
      else if (filter === 3) value = value + Math.floor((left + above) / 2);
      else if (filter === 4) value = value + paeth(left, above, upperLeft);
      else if (filter !== 0) throw new Error('Unsupported PNG predictor');

      current[column] = value & 0xff;
    }
  }
  return output;
}

export type CompressionResult = {
  data: Buffer;
  originalSize: number;
  replacedImages: number;
  optimized: boolean;
};

export async function compressPdf(
  file: UploadedFile,
  level: CompressionLevel,
): Promise<CompressionResult> {
  const { quality, maxDimension } = PRESETS[level];
  const document = await loadPdf(file);
  let replacedImages = 0;

  for (const [, object] of document.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    if (String(object.dict.lookup(PDFName.of('Subtype'))) !== '/Image') continue;

    const filter = String(object.dict.lookup(PDFName.of('Filter')));
    const width = Number(object.dict.lookup(PDFName.of('Width')));
    const height = Number(object.dict.lookup(PDFName.of('Height')));
    const bits = Number(object.dict.lookup(PDFName.of('BitsPerComponent')) ?? 8);
    const colorSpace = String(object.dict.lookup(PDFName.of('ColorSpace')) ?? '/DeviceRGB');

    if (!Number.isInteger(width) || !Number.isInteger(height) || bits !== 8) continue;
    if (object.dict.lookup(PDFName.of('Decode'))) continue;

    try {
      let reencoded: Buffer | null = null;
      let convertToRgb = false;

      if (filter === '/DCTDecode') {
        if (colorSpace !== '/DeviceRGB' && colorSpace !== '/DeviceGray') continue;
        let pipeline = sharp(Buffer.from(object.contents)).resize({
          width: maxDimension,
          height: maxDimension,
          fit: 'inside',
          withoutEnlargement: true,
        });
        if (colorSpace === '/DeviceGray') pipeline = pipeline.grayscale();
        reencoded = await pipeline.jpeg({ quality, mozjpeg: true }).toBuffer();
      } else if (filter === '/FlateDecode') {
        if (colorSpace !== '/DeviceRGB' && colorSpace !== '/DeviceGray') continue;
        const channels = colorSpace === '/DeviceGray' ? 1 : 3;
        let pixels: Buffer = zlib.inflateSync(Buffer.from(object.contents));
        const parameters = object.dict.lookup(PDFName.of('DecodeParms'));
        if (parameters instanceof PDFDict) {
          const predictor = Number(parameters.lookup(PDFName.of('Predictor')) ?? 1);
          const columns = Number(parameters.lookup(PDFName.of('Columns')) ?? width);
          if (predictor >= 10 && columns === width) {
            pixels = undoPngPredictor(pixels, width, height, channels);
          } else if (predictor > 1) {
            continue;
          }
        }
        if (pixels.length !== width * height * channels) continue;
        let pipeline = sharp(pixels, { raw: { width, height, channels } }).resize({
          width: maxDimension,
          height: maxDimension,
          fit: 'inside',
          withoutEnlargement: true,
        });
        if (channels === 1) pipeline = pipeline.grayscale();
        reencoded = await pipeline.jpeg({ quality, mozjpeg: true }).toBuffer();
        convertToRgb = true;
      }

      if (!reencoded) continue;
      (object as unknown as { contents: Uint8Array }).contents = new Uint8Array(reencoded);
      if (convertToRgb) {
        object.dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
        object.dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'));
        object.dict.delete(PDFName.of('DecodeParms'));
      }
      replacedImages += 1;
    } catch {
      continue;
    }
  }

  const candidate = Buffer.from(await document.save({ useObjectStreams: true }));
  const optimized = candidate.length < file.buffer.length;

  return {
    data: optimized ? candidate : file.buffer,
    originalSize: file.buffer.length,
    replacedImages,
    optimized,
  };
}
