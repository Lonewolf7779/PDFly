import { createCanvas } from '@napi-rs/canvas';
import {
  Document as DocxDocument,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  Paragraph,
  TextRun,
} from 'docx';
import ExcelJS from 'exceljs';
import mammoth from 'mammoth';
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import PptxGenJS from 'pptxgenjs';
import Tesseract from 'tesseract.js';
import { config } from '../config';
import { AppError } from '../errors';
import {
  assertSafeZipArchive,
  clampCanvasDimensions,
  MAX_EXTRACTED_TEXT_BYTES,
  MAX_PDF_PAGES,
  MAX_XLSX_ROWS_PER_SHEET,
  MAX_XLSX_SHEETS,
  RenderBudgetTracker,
  safeSharp,
  validatePdfViewBox,
} from '../security/guards';
import { baseName, hasSignature, isImage } from '../utils/files';
import {
  createPdfCanvasFactory,
  drawSafeText,
  getPdfjs,
  pdfjsDocParams,
} from './editor.service';
import type { OutputFile, UploadedFile } from './pdf.service';

type TextLine = {
  y: number;
  x: number;
  text: string;
  fontSize: number;
  items: { x: number; text: string }[];
};

async function extractStructuredPageLines(buffer: Buffer): Promise<{
  numPages: number;
  pages: TextLine[][];
}> {
  const pdfjs = await getPdfjs();
  let doc;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true }).promise;
  } catch {
    throw new AppError('Could not read this PDF. It may be password-protected or corrupted.', 422);
  }
  if (doc.numPages === 0) throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');
  if (doc.numPages > MAX_PDF_PAGES) {
    throw new AppError(`PDFs with more than ${MAX_PDF_PAGES} pages are not supported.`, 413, 'TOO_MANY_PAGES');
  }

  const pages: TextLine[][] = [];
  for (let p = 1; p <= Math.min(doc.numPages, 80); p += 1) {
    const page = await doc.getPage(p);
    validatePdfViewBox(page.view);
    const content = await page.getTextContent();
    const rowBuckets: { y: number; fontSize: number; cells: { x: number; text: string }[] }[] = [];

    for (const item of content.items) {
      if (!item || typeof item.str !== 'string' || !item.str.trim() || !Array.isArray(item.transform)) {
        continue;
      }
      const [, b, , d, tx, ty] = item.transform.map(Number);
      const fontSize = Math.max(8, Math.hypot(b || 0, d || 12));
      const existing = rowBuckets.find((row) => Math.abs(row.y - ty) <= 4.2);
      if (existing) {
        existing.cells.push({ x: tx, text: item.str.trim() });
        existing.fontSize = Math.max(existing.fontSize, fontSize);
      } else {
        rowBuckets.push({
          y: ty,
          fontSize,
          cells: [{ x: tx, text: item.str.trim() }],
        });
      }
    }

    rowBuckets.sort((a, b) => b.y - a.y);
    pages.push(
      rowBuckets.map((row) => {
        row.cells.sort((a, b) => a.x - b.x);
        return {
          y: row.y,
          x: row.cells[0]?.x ?? 0,
          text: row.cells.map((c) => c.text).join(' '),
          fontSize: row.fontSize,
          items: row.cells,
        };
      }),
    );
  }

  return { numPages: doc.numPages, pages };
}

export async function pdfToWord(file: UploadedFile): Promise<OutputFile> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }
  const { pages } = await extractStructuredPageLines(file.buffer);
  const children: Paragraph[] = [];

  const renderBudget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);
  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory(renderBudget);
  const rawDoc = await pdfjs.getDocument(
    pdfjsDocParams(file.buffer, { canvasFactory: factory }),
  ).promise;

  for (let idx = 0; idx < pages.length; idx += 1) {
    renderBudget.assertWithinDeadline();
    const lines = pages[idx];
    if (lines.length === 0) {
      // Scanned page fallback: embed rendered page image into Word doc
      const pdfPage = await rawDoc.getPage(idx + 1);
      validatePdfViewBox(pdfPage.view);
      const view = pdfPage.getViewport({ scale: 130 / 72 });
      const dims = renderBudget.reserveCanvas(view.width, view.height);
      const canvas = createCanvas(dims.width, dims.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await pdfPage.render({ canvasContext: ctx, viewport: view, canvasFactory: factory, background: '#ffffff' }).promise;
      const png = canvas.toBuffer('image/png');
      const dispW = 520;
      const dispH = Math.round((canvas.height / Math.max(1, canvas.width)) * dispW);
      children.push(
        new Paragraph({
          children: [
            new ImageRun({
              data: png,
              transformation: { width: dispW, height: dispH },
              type: 'png',
            }),
          ],
        }),
      );
    } else {
      for (const line of lines) {
        const heading =
          line.fontSize >= 20
            ? HeadingLevel.HEADING_1
            : line.fontSize >= 15
              ? HeadingLevel.HEADING_2
              : undefined;
        children.push(
          new Paragraph({
            heading,
            spacing: { after: 120 },
            children: [
              new TextRun({
                text: line.text,
                size: Math.round(Math.min(48, Math.max(18, line.fontSize * 2))),
                bold: line.fontSize >= 15,
              }),
            ],
          }),
        );
      }
    }

    if (idx < pages.length - 1) {
      children.push(new Paragraph({ children: [new PageBreak()] }));
    }
  }

  const wordDoc = new DocxDocument({
    creator: 'PDFly',
    title: baseName(file.originalname),
    sections: [{ children }],
  });

  const buffer = await Packer.toBuffer(wordDoc);
  return {
    name: `${baseName(file.originalname)}.docx`,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    data: Buffer.from(buffer),
  };
}

export async function pdfToExcel(file: UploadedFile): Promise<OutputFile> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }
  const { pages } = await extractStructuredPageLines(file.buffer);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'PDFly';
  workbook.created = new Date();

  pages.forEach((lines, pageIdx) => {
    const sheet = workbook.addWorksheet(`Page ${pageIdx + 1}`);
    if (lines.length === 0) {
      sheet.addRow(['(No selectable text detected on this page — run OCR PDF first for scanned tables)']);
      return;
    }

    // Build X-coordinate column anchors across multi-cell rows
    const xAnchors: number[] = [];
    for (const line of lines) {
      for (const cell of line.items) {
        if (!xAnchors.some((anchor) => Math.abs(anchor - cell.x) < 28)) {
          xAnchors.push(cell.x);
        }
      }
    }
    xAnchors.sort((a, b) => a - b);
    const maxCols = Math.min(24, Math.max(1, xAnchors.length));

    lines.forEach((line, rowIdx) => {
      if (line.items.length <= 1 || maxCols <= 1) {
        const added = sheet.addRow([line.text]);
        if (rowIdx === 0) added.font = { bold: true };
        return;
      }
      const rowValues = Array.from({ length: maxCols }, () => '');
      for (const item of line.items) {
        let bestCol = 0;
        let bestDist = Infinity;
        for (let c = 0; c < maxCols; c += 1) {
          const dist = Math.abs(item.x - xAnchors[c]);
          if (dist < bestDist) {
            bestDist = dist;
            bestCol = c;
          }
        }
        rowValues[bestCol] = rowValues[bestCol]
          ? `${rowValues[bestCol]} ${item.text}`
          : item.text;
      }
      const added = sheet.addRow(rowValues);
      if (rowIdx === 0) added.font = { bold: true };
    });

    sheet.columns.forEach((col) => {
      col.width = 22;
    });
  });

  const xlsxBuf = await workbook.xlsx.writeBuffer();
  return {
    name: `${baseName(file.originalname)}.xlsx`,
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    data: Buffer.from(xlsxBuf),
  };
}

export async function pdfToPpt(file: UploadedFile): Promise<OutputFile> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }
  const renderBudget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);
  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory(renderBudget);
  let source;
  try {
    source = await pdfjs.getDocument(
      pdfjsDocParams(file.buffer, { canvasFactory: factory }),
    ).promise;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('Could not read this PDF.', 422, 'UNREADABLE_PDF');
  }

  if (source.numPages === 0) throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');
  if (source.numPages > 60) throw new AppError('PDF to PowerPoint supports up to 60 slides.', 413, 'TOO_MANY_PAGES');

  const pptx = new PptxGenJS();
  pptx.author = 'PDFly';
  pptx.title = baseName(file.originalname);
  pptx.layout = 'LAYOUT_WIDE'; // 13.33 x 7.5 in

  const scale = 135 / 72;
  for (let p = 1; p <= source.numPages; p += 1) {
    const page = await source.getPage(p);
    validatePdfViewBox(page.view);
    const view = page.getViewport({ scale });
    const dims = renderBudget.reserveCanvas(view.width, view.height);
    const canvas = createCanvas(dims.width, dims.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: view, canvasFactory: factory, background: '#ffffff' }).promise;

    const jpg = await safeSharp(canvas.toBuffer('image/png'))
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 86, mozjpeg: true })
      .toBuffer();

    const slide = pptx.addSlide();
    slide.background = { color: 'F8FAFC' };
    const slideW = 13.33;
    const slideH = 7.5;
    const pageAspect = canvas.width / Math.max(1, canvas.height);
    let drawW = slideW;
    let drawH = slideW / pageAspect;
    if (drawH > slideH) {
      drawH = slideH;
      drawW = slideH * pageAspect;
    }

    slide.addImage({
      data: `image/jpeg;base64,${jpg.toString('base64')}`,
      x: (slideW - drawW) / 2,
      y: (slideH - drawH) / 2,
      w: drawW,
      h: drawH,
    });
  }

  const out = (await pptx.write({ outputType: 'nodebuffer' })) as Buffer;
  return {
    name: `${baseName(file.originalname)}.pptx`,
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    data: Buffer.from(out),
  };
}

function wrapParagraph(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i += 1) {
    if ((current + ' ' + words[i]).length <= maxChars) {
      current += ` ${words[i]}`;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines;
}

async function renderTextBlocksToPdf(
  blocks: { text: string; size: number; bold?: boolean; color?: string }[],
  title: string,
  pageSize: 'a4' | 'letter' = 'a4',
): Promise<Buffer> {
  const [pageW, pageH] = pageSize === 'letter' ? [612, 792] : [595.28, 841.89];
  const margin = 48;
  const contentW = pageW - margin * 2;

  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const boldFont = await doc.embedFont(StandardFonts.HelveticaBold);
  const fonts = new Map<string, PDFFont>([
    [StandardFonts.Helvetica, font],
    [StandardFonts.HelveticaBold, boldFont],
  ]);

  let page = doc.addPage([pageW, pageH]);
  let y = pageH - margin;

  for (const block of blocks) {
    if (!block.text.trim()) {
      y -= 8;
      continue;
    }
    const maxChars = Math.max(24, Math.floor(contentW / (block.size * 0.53)));
    const rawLines = block.text.split(/\r?\n/);
    for (const rawLine of rawLines) {
      const wrapped = wrapParagraph(rawLine, maxChars);
      for (const line of wrapped) {
        if (y - block.size * 1.4 < margin) {
          if (doc.getPageCount() >= MAX_PDF_PAGES) {
            throw new AppError(
              `Converted document exceeds the ${MAX_PDF_PAGES}-page limit.`,
              413,
              'TOO_MANY_PAGES',
            );
          }
          page = doc.addPage([pageW, pageH]);
          y = pageH - margin;
        }
        await drawSafeText(page, doc, fonts, line, margin, y, {
          color: block.color ?? '#0f172a',
          fontSize: block.size,
          font: 'helvetica',
          bold: block.bold,
          maxWidth: contentW,
        });
        y -= block.size * 1.42;
      }
    }
    y -= block.size * 0.35;
  }

  doc.setTitle(title);
  doc.setProducer('PDFly');
  return Buffer.from(await doc.save({ useObjectStreams: true }));
}

function htmlToBlocks(html: string): { text: string; size: number; bold?: boolean; color?: string }[] {
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n');

  const blocks: { text: string; size: number; bold?: boolean; color?: string }[] = [];
  const tagRegex = /<(h1|h2|h3|h4|p|li|tr|pre|blockquote|div)[^>]*>([\s\S]*?)<\/\1>/gi;
  const decodeEntities = (raw: string) =>
    raw
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/[ \t]+/g, ' ')
      .trim();

  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(cleaned)) !== null) {
    const tag = match[1].toLowerCase();
    const text = decodeEntities(match[2]);
    if (!text) continue;
    if (tag === 'h1') blocks.push({ text, size: 21, bold: true, color: '#1e1b4b' });
    else if (tag === 'h2') blocks.push({ text, size: 16, bold: true, color: '#1e293b' });
    else if (tag === 'h3' || tag === 'h4') blocks.push({ text, size: 13.5, bold: true });
    else if (tag === 'li') blocks.push({ text: `• ${text}`, size: 11 });
    else blocks.push({ text, size: 11 });
  }

  if (blocks.length === 0) {
    const fallback = decodeEntities(cleaned);
    if (fallback) blocks.push({ text: fallback, size: 11 });
  }
  return blocks;
}

export async function officeToPdf(file: UploadedFile): Promise<OutputFile> {
  const lower = file.originalname.toLowerCase();
  const stem = baseName(file.originalname);

  if (lower.endsWith('.docx')) {
    assertSafeZipArchive(file.buffer);
    let htmlResult;
    try {
      htmlResult = await mammoth.convertToHtml({ buffer: file.buffer });
    } catch {
      throw new AppError('Could not read this Word (.docx) document.', 422);
    }
    const blocks = htmlToBlocks(htmlResult.value);
    if (blocks.length === 0) blocks.push({ text: '(Empty Word document)', size: 11 });
    return {
      name: `${stem}.pdf`,
      mime: 'application/pdf',
      data: await renderTextBlocksToPdf(blocks, stem),
    };
  }

  if (lower.endsWith('.xlsx')) {
    assertSafeZipArchive(file.buffer);
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(file.buffer as never);
    } catch {
      throw new AppError('Could not read this Excel (.xlsx) workbook.', 422);
    }

    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const boldFont = await doc.embedFont(StandardFonts.HelveticaBold);
    const fonts = new Map<string, PDFFont>([
      [StandardFonts.Helvetica, font],
      [StandardFonts.HelveticaBold, boldFont],
    ]);

    if (workbook.worksheets.length > MAX_XLSX_SHEETS) {
      throw new AppError(
        `Excel workbook exceeds the ${MAX_XLSX_SHEETS}-sheet limit.`,
        413,
        'TOO_MANY_PAGES',
      );
    }

    for (const sheet of workbook.worksheets) {
      if (doc.getPageCount() >= MAX_PDF_PAGES) {
        throw new AppError(`Converted workbook exceeds ${MAX_PDF_PAGES} pages.`, 413, 'TOO_MANY_PAGES');
      }
      let page = doc.addPage([841.89, 595.28]); // Landscape A4 for spreadsheets
      let y = 555;
      await drawSafeText(page, doc, fonts, `Sheet: ${sheet.name}`, 36, y, {
        color: '#1e1b4b',
        fontSize: 14,
        font: 'helvetica',
        bold: true,
      });
      y -= 24;

      const colCount = Math.min(10, Math.max(1, sheet.columnCount || 5));
      const colW = (841.89 - 72) / colCount;
      let renderedRows = 0;

      sheet.eachRow({ includeEmpty: false }, (_row, rowNumber) => {
        if (renderedRows >= MAX_XLSX_ROWS_PER_SHEET) {
          throw new AppError(
            `Worksheet exceeds the ${MAX_XLSX_ROWS_PER_SHEET}-row conversion limit.`,
            413,
            'TOO_MANY_PAGES',
          );
        }
        renderedRows += 1;
        void rowNumber;
      });

      const nonEmptyRowNumbers: number[] = [];
      sheet.eachRow({ includeEmpty: false }, (_r, rn) => nonEmptyRowNumbers.push(rn));

      for (const rowNumber of nonEmptyRowNumbers) {
        const row = sheet.getRow(rowNumber);
        if (!row.hasValues) continue;
        if (y < 44) {
          if (doc.getPageCount() >= MAX_PDF_PAGES) {
            throw new AppError(`Converted workbook exceeds ${MAX_PDF_PAGES} pages.`, 413, 'TOO_MANY_PAGES');
          }
          page = doc.addPage([841.89, 595.28]);
          y = 555;
        }
        if (rowNumber === 1) {
          page.drawRectangle({ x: 36, y: y - 5, width: 841.89 - 72, height: 18, color: rgb(0.93, 0.95, 0.99) });
        }
        for (let c = 1; c <= colCount; c += 1) {
          const val = row.getCell(c).text?.trim() ?? '';
          if (!val) continue;
          await drawSafeText(page, doc, fonts, val.slice(0, 36), 40 + (c - 1) * colW, y, {
            color: '#0f172a',
            fontSize: 9.5,
            font: 'helvetica',
            bold: rowNumber === 1,
            maxWidth: colW - 8,
          });
        }
        y -= 17;
      }
    }

    if (doc.getPageCount() === 0) doc.addPage([595.28, 841.89]);
    doc.setProducer('PDFly');
    return {
      name: `${stem}.pdf`,
      mime: 'application/pdf',
      data: Buffer.from(await doc.save({ useObjectStreams: true })),
    };
  }

  if (lower.endsWith('.csv') || lower.endsWith('.txt') || lower.endsWith('.md')) {
    if (file.buffer.length > MAX_EXTRACTED_TEXT_BYTES) {
      throw new AppError('Text document exceeds maximum supported size.', 413, 'TEXT_LIMIT_EXCEEDED');
    }
    const raw = file.buffer.toString('utf8');
    const lines = raw.split(/\r?\n/).map((line) => ({
      text: lower.endsWith('.csv') ? line.split(',').join('   |   ') : line,
      size: line.startsWith('# ') ? 18 : line.startsWith('## ') ? 14 : 10.5,
      bold: line.startsWith('#'),
    }));
    return {
      name: `${stem}.pdf`,
      mime: 'application/pdf',
      data: await renderTextBlocksToPdf(lines, stem),
    };
  }

  throw new AppError('Upload a .docx, .xlsx, .csv, .txt or .md file to convert to PDF.', 415);
}

export async function htmlToPdf(
  file: UploadedFile,
  options: { pageSize: 'a4' | 'letter' },
): Promise<OutputFile> {
  const rawHtml = file.buffer.toString('utf8');
  if (!rawHtml.trim()) throw new AppError('The uploaded HTML file is empty.');
  const blocks = htmlToBlocks(rawHtml);
  if (blocks.length === 0) throw new AppError('No readable content found in HTML.');
  const stem = baseName(file.originalname);
  return {
    name: `${stem}.pdf`,
    mime: 'application/pdf',
    data: await renderTextBlocksToPdf(blocks, stem, options.pageSize),
  };
}

export type OcrPdfOptions = {
  lang: 'eng' | 'hin' | 'guj' | 'mar' | 'tam' | 'tel' | 'ben' | 'spa' | 'fra' | 'deu';
  outputFormat: 'pdf' | 'txt';
};

export async function ocrPdf(
  file: UploadedFile,
  options: OcrPdfOptions,
): Promise<OutputFile> {
  const stem = baseName(file.originalname);
  const pageImages: { png: Buffer; widthPt: number; heightPt: number }[] = [];

  const renderBudget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);

  if (isImage(file.buffer)) {
    const meta = await safeSharp(file.buffer).metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    const clamped = clampCanvasDimensions(w, h);
    renderBudget.reserveCanvas(clamped.width, clamped.height);
    pageImages.push({
      png: await safeSharp(file.buffer)
        .resize({ width: clamped.width, height: clamped.height, fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer(),
      widthPt: w * 0.75,
      heightPt: h * 0.75,
    });
  } else if (hasSignature(file.buffer, 'pdf')) {
    const pdfjs = await getPdfjs();
    const factory = createPdfCanvasFactory(renderBudget);
    let source;
    try {
      source = await pdfjs.getDocument(
        pdfjsDocParams(file.buffer, { canvasFactory: factory }),
      ).promise;
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('Could not read this PDF for OCR.', 422, 'UNREADABLE_PDF');
    }
    if (source.numPages === 0) throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');
    if (source.numPages > MAX_PDF_PAGES) {
      throw new AppError(`PDFs with more than ${MAX_PDF_PAGES} pages are not supported.`, 413, 'TOO_MANY_PAGES');
    }
    const maxPages = Math.min(source.numPages, 15);
    const scale = 160 / 72;
    for (let p = 1; p <= maxPages; p += 1) {
      const page = await source.getPage(p);
      validatePdfViewBox(page.view);
      const ptView = page.getViewport({ scale: 1 });
      const view = page.getViewport({ scale });
      const dims = renderBudget.reserveCanvas(view.width, view.height);
      const canvas = createCanvas(dims.width, dims.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: view, canvasFactory: factory, background: '#ffffff' }).promise;
      pageImages.push({
        png: canvas.toBuffer('image/png'),
        widthPt: ptView.width,
        heightPt: ptView.height,
      });
    }
  } else {
    throw new AppError('Upload a PDF or image (JPG, PNG, WebP) for OCR.', 415);
  }

  const worker = await Tesseract.createWorker(options.lang);
  const recognizedPages: string[] = [];
  try {
    for (const img of pageImages) {
      const res = await worker.recognize(img.png);
      recognizedPages.push(res.data.text.trim());
    }
  } finally {
    await worker.terminate();
  }

  if (options.outputFormat === 'txt') {
    const combined = recognizedPages
      .map((text, idx) => `--- Page ${idx + 1} ---\n${text}`)
      .join('\n\n');
    return {
      name: `${stem}-ocr.txt`,
      mime: 'text/plain; charset=utf-8',
      data: Buffer.from(combined + '\n', 'utf8'),
    };
  }

  // Searchable PDF: original visual scan + invisible searchable text layer + appended summary
  const out = await PDFDocument.create();
  const font = await out.embedFont(StandardFonts.Helvetica);
  const fonts = new Map<string, PDFFont>([[StandardFonts.Helvetica, font]]);

  for (let i = 0; i < pageImages.length; i += 1) {
    const item = pageImages[i];
    const jpg = await safeSharp(item.png).flatten({ background: '#ffffff' }).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
    const embedded = await out.embedJpg(jpg);
    const page = out.addPage([item.widthPt, item.heightPt]);
    page.drawImage(embedded, { x: 0, y: 0, width: item.widthPt, height: item.heightPt });

    const lines = (recognizedPages[i] ?? '').split(/\r?\n/).filter(Boolean);
    let y = item.heightPt - 28;
    for (const line of lines.slice(0, 60)) {
      await drawSafeText(page, out, fonts, line, 24, Math.max(16, y), {
        color: '#000000',
        fontSize: 10,
        font: 'helvetica',
        opacity: 0.01, // Invisible selectable/searchable text layer!
        maxWidth: item.widthPt - 48,
      });
      y -= 13;
    }
  }

  out.setTitle(`${stem} (OCR Searchable)`);
  out.setProducer('PDFly OCR');
  return {
    name: `${stem}-ocr.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await out.save({ useObjectStreams: true })),
  };
}
