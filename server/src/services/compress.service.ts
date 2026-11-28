import zlib from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import sharp from 'sharp';
import { createPdfCanvasFactory, getPdfjs } from './editor.service';
import { loadPdf, type UploadedFile } from './pdf.service';

export type CompressionLevel = 'light' | 'balanced' | 'strong' | 'extreme';

const PRESETS: Record<CompressionLevel, { quality: number; maxDimension: number }> = {
  light: { quality: 85, maxDimension: 4000 },
  balanced: { quality: 70, maxDimension: 2500 },
  strong: { quality: 50, maxDimension: 1600 },
  extreme: { quality: 32, maxDimension: 1100 },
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

async function reencodeEmbeddedImages(
  file: UploadedFile,
  quality: number,
  maxDimension: number,
): Promise<{ candidate: Buffer; replacedImages: number }> {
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

  return {
    candidate: Buffer.from(await document.save({ useObjectStreams: true })),
    replacedImages,
  };
}

async function rasterCompressToTarget(
  file: UploadedFile,
  targetBytes: number,
): Promise<Buffer | null> {
  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory();
  let source;
  try {
    source = await pdfjs.getDocument({
      data: new Uint8Array(file.buffer),
      canvasFactory: factory,
      useSystemFonts: true,
      disableFontFace: false,
    }).promise;
  } catch {
    return null;
  }

  if (source.numPages === 0 || source.numPages > 50) return null;

  const attempts = [
    { dpi: 130, quality: 58 },
    { dpi: 105, quality: 42 },
    { dpi: 82, quality: 30 },
  ];

  let smallest: Buffer | null = null;
  for (const attempt of attempts) {
    const out = await PDFDocument.create();
    const scale = attempt.dpi / 72;
    for (let pageNum = 1; pageNum <= source.numPages; pageNum += 1) {
      const page = await source.getPage(pageNum);
      const ptView = page.getViewport({ scale: 1 });
      const view = page.getViewport({ scale });
      const canvas = createCanvas(Math.max(1, Math.floor(view.width)), Math.max(1, Math.floor(view.height)));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: view, canvasFactory: factory, background: '#ffffff' }).promise;
      const jpg = await sharp(canvas.toBuffer('image/png'))
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: attempt.quality, mozjpeg: true })
        .toBuffer();
      const embedded = await out.embedJpg(jpg);
      const outPage = out.addPage([ptView.width, ptView.height]);
      outPage.drawImage(embedded, { x: 0, y: 0, width: ptView.width, height: ptView.height });
    }
    const saved = Buffer.from(await out.save({ useObjectStreams: true }));
    if (!smallest || saved.length < smallest.length) smallest = saved;
    if (saved.length <= targetBytes) return saved;
  }

  return smallest;
}

export async function compressPdf(
  file: UploadedFile,
  level: CompressionLevel,
  targetKb?: number,
): Promise<CompressionResult> {
  const { quality, maxDimension } = PRESETS[level];
  const initial = await reencodeEmbeddedImages(file, quality, maxDimension);
  let replacedImages = initial.replacedImages;
  let best = initial.candidate.length < file.buffer.length ? initial.candidate : file.buffer;

  if (targetKb && targetKb > 0) {
    const targetBytes = targetKb * 1024;
    const extraPasses = [
      { quality: 42, maxDimension: 1400 },
      { quality: 26, maxDimension: 950 },
    ];
    for (const pass of extraPasses) {
      if (best.length <= targetBytes) break;
      const attempt = await reencodeEmbeddedImages(file, pass.quality, pass.maxDimension);
      if (attempt.candidate.length < best.length) {
        best = attempt.candidate;
        replacedImages = Math.max(replacedImages, attempt.replacedImages);
      }
    }
    if (best.length > targetBytes) {
      const rasterized = await rasterCompressToTarget(file, targetBytes);
      if (rasterized && rasterized.length < best.length) {
        best = rasterized;
      }
    }
  }

  const optimized = best.length < file.buffer.length;
  return {
    data: optimized ? best : file.buffer,
    originalSize: file.buffer.length,
    replacedImages,
    optimized,
  };
}
