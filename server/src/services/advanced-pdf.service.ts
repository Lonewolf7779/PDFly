import { randomBytes } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import {
  PDFDocument,
  PDFHexString,
  PDFName,
  StandardFonts,
  rgb,
} from 'pdf-lib';
import sharp from 'sharp';
import { AppError, assert } from '../errors';
import { baseName, hasSignature } from '../utils/files';
import {
  createPdfCanvasFactory,
  drawSafeText,
  getPdfjs,
  pdfjsDocParams,
} from './editor.service';
import { encryptPdfDocument } from './pdf-encrypt';
import { loadPdf, type OutputFile, type UploadedFile } from './pdf.service';

export type ProtectPdfOptions = {
  password: string;
  ownerPassword?: string;
  allowPrinting: boolean;
  allowCopying: boolean;
};

export async function protectPdf(
  file: UploadedFile,
  options: ProtectPdfOptions,
): Promise<OutputFile> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError(`"${file.originalname}" is not a valid PDF file.`, 415);
  }
  const password = options.password.trim();
  assert(password.length >= 1, 'Enter a password to protect this PDF.');

  const encrypted = await encryptPdfDocument(file.buffer, {
    userPassword: password,
    ownerPassword: options.ownerPassword?.trim() || password,
    allowPrinting: options.allowPrinting,
    allowCopying: options.allowCopying,
  });

  return {
    name: `${baseName(file.originalname)}-protected.pdf`,
    mime: 'application/pdf',
    data: encrypted,
  };
}

export type UnlockPdfOptions = {
  password?: string;
};

export async function unlockPdf(
  file: UploadedFile,
  options: UnlockPdfOptions,
): Promise<OutputFile> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError(`"${file.originalname}" is not a valid PDF file.`, 415);
  }

  // Fast path: unencrypted or owner-only metadata restrictions handled directly by pdf-lib
  if (!options.password?.trim()) {
    try {
      const quickDoc = await PDFDocument.load(file.buffer, { ignoreEncryption: true });
      if (!quickDoc.isEncrypted) {
        return {
          name: `${baseName(file.originalname)}-unlocked.pdf`,
          mime: 'application/pdf',
          data: Buffer.from(await quickDoc.save({ useObjectStreams: true })),
        };
      }
    } catch {
      /* Proceed to full pdfjs decryption */
    }
  }

  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory();
  let source;
  try {
    source = await pdfjs.getDocument(
      pdfjsDocParams(file.buffer, {
        password: options.password ?? '',
        canvasFactory: factory,
      }),
    ).promise;
  } catch (err: unknown) {
    const errName = (err as { name?: string })?.name ?? '';
    if (errName === 'PasswordException') {
      throw new AppError(
        options.password
          ? 'Incorrect password for this PDF. Please check the password and try again.'
          : 'This PDF requires an open password. Enter the password to unlock it.',
        422,
        'INVALID_PDF_PASSWORD',
      );
    }
    throw new AppError('Could not unlock this PDF. It may be corrupted.', 422);
  }

  if (source.numPages === 0) throw new AppError('This PDF has no pages.', 422);
  if (source.numPages > 100) throw new AppError('Unlock supports up to 100 pages per document.');

  const out = await PDFDocument.create();
  const scale = 150 / 72;

  for (let pageNum = 1; pageNum <= source.numPages; pageNum += 1) {
    const page = await source.getPage(pageNum);
    const ptView = page.getViewport({ scale: 1 });
    const renderView = page.getViewport({ scale });
    const canvas = createCanvas(
      Math.max(1, Math.floor(renderView.width)),
      Math.max(1, Math.floor(renderView.height)),
    );
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({
      canvasContext: ctx,
      viewport: renderView,
      canvasFactory: factory,
      background: '#ffffff',
    }).promise;

    const jpg = await sharp(canvas.toBuffer('image/png'))
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 90, mozjpeg: true })
      .toBuffer();
    const embedded = await out.embedJpg(jpg);
    const outPage = out.addPage([ptView.width, ptView.height]);
    outPage.drawImage(embedded, { x: 0, y: 0, width: ptView.width, height: ptView.height });
  }

  out.setProducer('PDFly');
  return {
    name: `${baseName(file.originalname)}-unlocked.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await out.save({ useObjectStreams: true })),
  };
}

export type OrganizePdfOptions = {
  order: string;
  reverse: boolean;
};

export async function organizePdf(
  file: UploadedFile,
  options: OrganizePdfOptions,
): Promise<OutputFile> {
  const source = await loadPdf(file);
  const total = source.getPageCount();
  const out = await PDFDocument.create();
  const firstSize = source.getPage(0).getSize();

  if (options.order.trim()) {
    const tokens = options.order
      .split(/[\s,;]+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) throw new AppError('Specify at least one page token.');

    for (const token of tokens) {
      if (token === 'blank' || token === 'b') {
        out.addPage([firstSize.width, firstSize.height]);
        continue;
      }
      const rangeMatch = /^(\d+)(?:-(\d*))?$/.exec(token);
      if (!rangeMatch) {
        throw new AppError(
          `Invalid token "${token}". Use page numbers (1, 3-5), "blank", or check Reverse.`,
        );
      }
      const start = Number(rangeMatch[1]);
      const end =
        rangeMatch[2] === undefined ? start : rangeMatch[2] === '' ? total : Number(rangeMatch[2]);
      if (start < 1 || start > total || end < 1 || end > total) {
        throw new AppError(`Page "${token}" is outside this document (1-${total}).`);
      }
      const step = start <= end ? 1 : -1;
      for (let p = start; step > 0 ? p <= end : p >= end; p += step) {
        const [copied] = await out.copyPages(source, [p - 1]);
        out.addPage(copied);
      }
    }
  } else {
    const indices = source.getPageIndices();
    if (options.reverse) indices.reverse();
    const copied = await out.copyPages(source, indices);
    copied.forEach((p) => out.addPage(p));
  }

  if (options.reverse && options.order.trim()) {
    // Already ordered manually; reverse if user also checked reverse
    const current = await PDFDocument.load(await out.save());
    const rev = await PDFDocument.create();
    const revIndices = current.getPageIndices().reverse();
    const copied = await rev.copyPages(current, revIndices);
    copied.forEach((p) => rev.addPage(p));
    rev.setProducer('PDFly');
    return {
      name: `${baseName(file.originalname)}-organized.pdf`,
      mime: 'application/pdf',
      data: Buffer.from(await rev.save({ useObjectStreams: true })),
    };
  }

  out.setProducer('PDFly');
  return {
    name: `${baseName(file.originalname)}-organized.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await out.save({ useObjectStreams: true })),
  };
}

export type RedactPdfOptions = {
  terms: string;
  redactEmails: boolean;
  redactPhones: boolean;
  redactDigits: boolean;
};

export async function redactPdf(
  file: UploadedFile,
  options: RedactPdfOptions,
): Promise<OutputFile> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError(`"${file.originalname}" is not a valid PDF file.`, 415);
  }
  const termList = options.terms
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (
    termList.length === 0 &&
    !options.redactEmails &&
    !options.redactPhones &&
    !options.redactDigits
  ) {
    throw new AppError('Enter words to redact or enable Email / Phone / ID pattern redaction.');
  }

  const emailRe = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
  const phoneRe = /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3,5}\)?[\s.-]?)\d{3,4}[\s.-]?\d{3,4}/;
  const digitsRe = /\b(?:\d[ -]*?){9,16}\b/;

  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory();
  let source;
  try {
    source = await pdfjs.getDocument(pdfjsDocParams(file.buffer, { canvasFactory: factory })).promise;
  } catch {
    throw new AppError('Could not read this PDF for redaction.', 422);
  }

  if (source.numPages === 0) throw new AppError('This PDF has no pages.', 422);
  if (source.numPages > 80) throw new AppError('Permanent redaction supports up to 80 pages.');

  const out = await PDFDocument.create();
  const scale = 150 / 72;

  for (let pageNum = 1; pageNum <= source.numPages; pageNum += 1) {
    const page = await source.getPage(pageNum);
    const ptView = page.getViewport({ scale: 1 });
    const renderView = page.getViewport({ scale });
    const canvas = createCanvas(
      Math.max(1, Math.floor(renderView.width)),
      Math.max(1, Math.floor(renderView.height)),
    );
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({
      canvasContext: ctx,
      viewport: renderView,
      canvasFactory: factory,
      background: '#ffffff',
    }).promise;

    const textContent = await page.getTextContent();
    ctx.fillStyle = '#000000';
    for (const item of textContent.items) {
      if (!item || typeof item.str !== 'string' || !Array.isArray(item.transform)) continue;
      const str = item.str;
      if (!str.trim()) continue;
      const lower = str.toLowerCase();
      const shouldRedact =
        termList.some((term) => lower.includes(term)) ||
        (options.redactEmails && emailRe.test(str)) ||
        (options.redactPhones && phoneRe.test(str)) ||
        (options.redactDigits && digitsRe.test(str));

      if (!shouldRedact) continue;
      const [, b, , d, tx, ty] = item.transform.map(Number);
      const fontPt = Math.max(8, Math.hypot(b || 0, d || 12));
      const widthPt = Math.max(fontPt, Number(item.width) || str.length * fontPt * 0.55);

      const xPx = (tx - 2) * scale;
      const yPx = (ptView.height - ty - fontPt * 0.92) * scale;
      const wPx = (widthPt + 4) * scale;
      const hPx = fontPt * 1.2 * scale;
      ctx.fillRect(xPx, yPx, wPx, hPx);
    }

    const jpg = await sharp(canvas.toBuffer('image/png'))
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 86, mozjpeg: true })
      .toBuffer();
    const embedded = await out.embedJpg(jpg);
    const outPage = out.addPage([ptView.width, ptView.height]);
    outPage.drawImage(embedded, { x: 0, y: 0, width: ptView.width, height: ptView.height });
  }

  out.setTitle('Redacted Document');
  out.setProducer('PDFly');
  return {
    name: `${baseName(file.originalname)}-redacted.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await out.save({ useObjectStreams: true })),
  };
}

async function extractLinesPerPage(buffer: Buffer): Promise<string[][]> {
  const pdfjs = await getPdfjs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true }).promise;
  const pages: string[][] = [];
  for (let p = 1; p <= doc.numPages; p += 1) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const lineMap = new Map<number, string[]>();
    for (const item of content.items) {
      if (!item || typeof item.str !== 'string' || !item.str.trim() || !Array.isArray(item.transform)) continue;
      const yBucket = Math.round(Number(item.transform[5]) / 4) * 4;
      const list = lineMap.get(yBucket) ?? [];
      list.push(item.str.trim());
      lineMap.set(yBucket, list);
    }
    const sortedYs = [...lineMap.keys()].sort((a, b) => b - a);
    pages.push(sortedYs.map((y) => (lineMap.get(y) ?? []).join(' ').trim()).filter(Boolean));
  }
  return pages;
}

export async function comparePdfs(files: UploadedFile[]): Promise<OutputFile> {
  assert(files.length >= 2, 'Upload two PDF files to compare.');
  if (!hasSignature(files[0].buffer, 'pdf') || !hasSignature(files[1].buffer, 'pdf')) {
    throw new AppError('Both uploaded files must be valid PDFs.', 415);
  }

  const [pagesA, pagesB] = await Promise.all([
    extractLinesPerPage(files[0].buffer),
    extractLinesPerPage(files[1].buffer),
  ]);

  const report = await PDFDocument.create();
  const font = await report.embedFont(StandardFonts.Helvetica);
  const boldFont = await report.embedFont(StandardFonts.HelveticaBold);
  const fonts = new Map([
    [StandardFonts.Helvetica, font],
    [StandardFonts.HelveticaBold, boldFont],
  ]);

  const maxPages = Math.max(pagesA.length, pagesB.length);
  let page = report.addPage([595.28, 841.89]);
  let cursorY = 795;

  const ensureSpace = (needed: number) => {
    if (cursorY - needed < 48) {
      page = report.addPage([595.28, 841.89]);
      cursorY = 795;
    }
  };

  await drawSafeText(page, report, fonts, 'PDFly Comparison Report', 42, cursorY, {
    color: '#1e1b4b',
    fontSize: 20,
    font: 'helvetica',
    bold: true,
  });
  cursorY -= 26;
  await drawSafeText(
    page,
    report,
    fonts,
    `Document A: ${files[0].originalname} (${pagesA.length} pages)   vs   Document B: ${files[1].originalname} (${pagesB.length} pages)`,
    42,
    cursorY,
    { color: '#475569', fontSize: 10, font: 'helvetica', maxWidth: 510 },
  );
  cursorY -= 24;

  let totalDiffs = 0;
  for (let idx = 0; idx < maxPages; idx += 1) {
    const linesA = pagesA[idx] ?? [];
    const linesB = pagesB[idx] ?? [];
    const setB = new Set(linesB);
    const setA = new Set(linesA);
    const removed = linesA.filter((line) => !setB.has(line));
    const added = linesB.filter((line) => !setA.has(line));

    ensureSpace(44);
    page.drawRectangle({ x: 40, y: cursorY - 6, width: 515, height: 20, color: rgb(0.94, 0.96, 0.99) });
    await drawSafeText(
      page,
      report,
      fonts,
      `Page ${idx + 1}: ${removed.length === 0 && added.length === 0 ? 'Identical text' : `${added.length} added, ${removed.length} removed`}`,
      48,
      cursorY,
      { color: '#0f172a', fontSize: 11, font: 'helvetica', bold: true },
    );
    cursorY -= 22;

    for (const rem of removed.slice(0, 30)) {
      totalDiffs += 1;
      ensureSpace(18);
      await drawSafeText(page, report, fonts, `- ${rem.slice(0, 110)}`, 52, cursorY, {
        color: '#dc2626',
        fontSize: 9.5,
        font: 'helvetica',
        maxWidth: 495,
      });
      cursorY -= 15;
    }
    for (const add of added.slice(0, 30)) {
      totalDiffs += 1;
      ensureSpace(18);
      await drawSafeText(page, report, fonts, `+ ${add.slice(0, 110)}`, 52, cursorY, {
        color: '#059669',
        fontSize: 9.5,
        font: 'helvetica',
        maxWidth: 495,
      });
      cursorY -= 15;
    }
    cursorY -= 8;
  }

  if (totalDiffs === 0) {
    ensureSpace(30);
    await drawSafeText(
      page,
      report,
      fonts,
      'Result: Both documents contain identical extracted text across all pages.',
      42,
      cursorY,
      { color: '#059669', fontSize: 12, font: 'helvetica', bold: true },
    );
  }

  report.setTitle('PDF Comparison Report');
  report.setProducer('PDFly');
  return {
    name: `${baseName(files[0].originalname)}-vs-${baseName(files[1].originalname)}-diff.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await report.save({ useObjectStreams: true })),
  };
}

export async function repairPdf(file: UploadedFile): Promise<OutputFile> {
  // Try tolerant pdf-lib parse first, falling back to pdfjs page-level stream reconstruction
  try {
    const loaded = await PDFDocument.load(file.buffer, {
      ignoreEncryption: true,
      throwOnInvalidObject: false,
    });
    if (loaded.getPageCount() > 0) {
      const clean = await PDFDocument.create();
      const copied = await clean.copyPages(loaded, loaded.getPageIndices());
      copied.forEach((p) => clean.addPage(p));
      clean.setProducer('PDFly Repair Engine');
      return {
        name: `${baseName(file.originalname)}-repaired.pdf`,
        mime: 'application/pdf',
        data: Buffer.from(await clean.save({ useObjectStreams: true })),
      };
    }
  } catch {
    /* Fall through to deep stream recovery */
  }

  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory();
  let source;
  try {
    source = await pdfjs.getDocument({
      data: new Uint8Array(file.buffer),
      stopAtErrors: false,
      canvasFactory: factory,
      useSystemFonts: true,
    }).promise;
  } catch {
    throw new AppError('This file is too severely damaged to recover any PDF pages.', 422);
  }

  if (source.numPages === 0) {
    throw new AppError('No recoverable pages were found in this PDF.', 422);
  }

  const out = await PDFDocument.create();
  const scale = 150 / 72;
  for (let p = 1; p <= Math.min(source.numPages, 80); p += 1) {
    try {
      const page = await source.getPage(p);
      const ptView = page.getViewport({ scale: 1 });
      const view = page.getViewport({ scale });
      const canvas = createCanvas(Math.max(1, Math.floor(view.width)), Math.max(1, Math.floor(view.height)));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: view, canvasFactory: factory, background: '#ffffff' }).promise;
      const jpg = await sharp(canvas.toBuffer('image/png')).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
      const img = await out.embedJpg(jpg);
      const outPage = out.addPage([ptView.width, ptView.height]);
      outPage.drawImage(img, { x: 0, y: 0, width: ptView.width, height: ptView.height });
    } catch {
      /* Skip unrecoverable corrupt page */
    }
  }

  if (out.getPageCount() === 0) {
    throw new AppError('No pages could be salvaged from this file.', 422);
  }
  out.setProducer('PDFly Repair Engine');
  return {
    name: `${baseName(file.originalname)}-repaired.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await out.save({ useObjectStreams: true })),
  };
}

export async function pdfToPdfA(
  file: UploadedFile,
  options: { title?: string; author?: string },
): Promise<OutputFile> {
  const document = await loadPdf(file);
  const title = (options.title?.trim() || document.getTitle() || baseName(file.originalname))
    .replace(/[<>&]/g, '');
  const author = (options.author?.trim() || document.getAuthor() || 'PDFly Archiver')
    .replace(/[<>&]/g, '');
  const nowIso = new Date().toISOString();

  document.setTitle(title);
  document.setAuthor(author);
  document.setProducer('PDFly PDF/A Archiver');
  document.setCreationDate(new Date());
  document.setModificationDate(new Date());

  const xmp = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"
      xmlns:dc="http://purl.org/dc/elements/1.1/"
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
      <pdfaid:part>1</pdfaid:part>
      <pdfaid:conformance>B</pdfaid:conformance>
      <xmp:CreateDate>${nowIso}</xmp:CreateDate>
      <xmp:ModifyDate>${nowIso}</xmp:ModifyDate>
      <xmp:CreatorTool>PDFly</xmp:CreatorTool>
      <pdf:Producer>PDFly PDF/A Archiver</pdf:Producer>
      <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${title}</rdf:li></rdf:Alt></dc:title>
      <dc:creator><rdf:Seq><rdf:li>${author}</rdf:li></rdf:Seq></dc:creator>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

  const xmpBytes = Buffer.from(xmp, 'utf8');
  const metadataStream = document.context.stream(xmpBytes, {
    Type: 'Metadata',
    Subtype: 'XML',
    Length: xmpBytes.length,
  });
  const metadataRef = document.context.register(metadataStream);
  document.catalog.set(PDFName.of('Metadata'), metadataRef);
  document.catalog.set(PDFName.of('MarkInfo'), document.context.obj({ Marked: true }));

  const idHex = randomBytes(16).toString('hex');
  document.context.trailerInfo.ID = document.context.obj([
    PDFHexString.of(idHex),
    PDFHexString.of(idHex),
  ]);

  return {
    name: `${baseName(file.originalname)}-pdfa.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await document.save({ useObjectStreams: false })),
  };
}
