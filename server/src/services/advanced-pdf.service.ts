import { createCanvas } from '@napi-rs/canvas';
import {
  EncryptedPDFError,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFStream,
  StandardFonts,
  rgb,
} from 'pdf-lib';
import { config } from '../config';
import { AppError, assert } from '../errors';
import {
  MAX_EXTRACTED_TEXT_BYTES,
  MAX_PDF_PAGES,
  RenderBudgetTracker,
  safeSharp,
  validatePdfViewBox,
} from '../security/guards';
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
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }
  const password = options.password.trim();
  assert(password.length >= 1, 'Enter a password to protect this PDF.');

  let probe: PDFDocument;
  let probePageCount = 0;
  try {
    probe = await PDFDocument.load(file.buffer, { ignoreEncryption: true });
    probePageCount = probe.getPageCount();
  } catch {
    throw new AppError('Could not read this PDF document. It may be corrupted.', 422, 'CORRUPT_PDF');
  }
  if (probe.isEncrypted) {
    throw new AppError(
      'This PDF is already encrypted. Unlock the document first before applying a new password.',
      422,
      'ALREADY_ENCRYPTED_PDF',
    );
  }
  if (probePageCount === 0) {
    throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');
  }
  if (probePageCount > MAX_PDF_PAGES) {
    throw new AppError(`PDFs with more than ${MAX_PDF_PAGES} pages are not supported.`, 413, 'TOO_MANY_PAGES');
  }

  let encrypted: Buffer;
  try {
    encrypted = await encryptPdfDocument(file.buffer, {
      userPassword: password,
      ownerPassword: options.ownerPassword?.trim() || password,
      allowPrinting: options.allowPrinting,
      allowCopying: options.allowCopying,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('Could not encrypt this PDF document.', 422, 'ENCRYPT_FAILED');
  }

  return {
    name: `${baseName(file.originalname)}-protected.pdf`,
    mime: 'application/pdf',
    data: encrypted,
  };
}

export type UnlockPdfOptions = {
  password?: string;
};

/**
 * Lossless Unlock PDF (Directive 003 Task 7):
 * - Preserves verified lossless pass-through for unencrypted PDFs.
 * - Validates open passwords against encrypted PDFs (preserving 422 INVALID_PDF_PASSWORD on wrong/missing passwords).
 * - Rejects encrypted PDFs whose decryption would require lossy page rasterization (422 LOSSY_UNLOCK_BLOCKED),
 *   preventing silent destruction of selectable text, vector graphics, hyperlinks, bookmarks, and form fields
 *   until native lossless QPDF decryption is integrated.
 */
export async function unlockPdf(
  file: UploadedFile,
  options: UnlockPdfOptions,
): Promise<OutputFile> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }

  let quickDoc: PDFDocument | null = null;
  let quickPageCount = 0;
  try {
    quickDoc = await PDFDocument.load(file.buffer, { ignoreEncryption: true });
    quickPageCount = quickDoc.getPageCount();
  } catch {
    quickDoc = null;
  }

  if (quickDoc && !quickDoc.isEncrypted) {
    if (quickPageCount === 0) throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');
    if (quickPageCount > MAX_PDF_PAGES) {
      throw new AppError(`PDFs with more than ${MAX_PDF_PAGES} pages are not supported.`, 413, 'TOO_MANY_PAGES');
    }
    return {
      name: `${baseName(file.originalname)}-unlocked.pdf`,
      mime: 'application/pdf',
      data: Buffer.from(await quickDoc.save({ useObjectStreams: true })),
    };
  }

  // Encrypted or unrecognized structure: verify password & readability via pdf.js without rasterizing
  const pdfjs = await getPdfjs();
  let source;
  try {
    source = await pdfjs.getDocument(
      pdfjsDocParams(file.buffer, {
        password: options.password ?? '',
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
    throw new AppError('Could not unlock this PDF. It may be corrupted.', 422, 'CORRUPT_PDF');
  }

  const numPages = source.numPages;
  await source.destroy?.().catch(() => undefined);
  if (numPages === 0) throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');

  throw new AppError(
    'Lossless unlocking for encrypted PDFs is temporarily unavailable pending native QPDF integration. PDFly blocks fallback page rasterization so selectable text, vector graphics, hyperlinks, and form fields are never silently destroyed.',
    422,
    'LOSSY_UNLOCK_BLOCKED',
  );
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
    if (tokens.length > MAX_PDF_PAGES) {
      throw new AppError(`Output cannot exceed ${MAX_PDF_PAGES} pages.`, 413, 'TOO_MANY_PAGES');
    }

    for (const token of tokens) {
      if (token === 'blank' || token === 'b') {
        out.addPage([firstSize.width, firstSize.height]);
        continue;
      }
      const rangeMatch = /^(\d+)(?:-(\d*))?$/.exec(token);
      if (!rangeMatch) {
        throw new AppError(
          'Invalid page sequence token. Use page numbers (1, 3-5), "blank", or check Reverse.',
        );
      }
      const start = Number(rangeMatch[1]);
      const end =
        rangeMatch[2] === undefined ? start : rangeMatch[2] === '' ? total : Number(rangeMatch[2]);
      if (start < 1 || start > total || end < 1 || end > total) {
        throw new AppError(`Requested page range is outside this document (1-${total}).`);
      }
      const step = start <= end ? 1 : -1;
      for (let p = start; step > 0 ? p <= end : p >= end; p += step) {
        if (out.getPageCount() >= MAX_PDF_PAGES) {
          throw new AppError(`Output cannot exceed ${MAX_PDF_PAGES} pages.`, 413, 'TOO_MANY_PAGES');
        }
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

type PdfQuad = [
  [number, number],
  [number, number],
  [number, number],
  [number, number],
];

type SpanGeometry = {
  str: string;
  tx: number;
  ty: number;
  ux: number;
  uy: number;
  vx: number;
  vy: number;
  fontPt: number;
  advancePt: number;
  along: number;
  perp: number;
};

type CharRef = {
  spanIdx: number;
  charOffset: number;
  isSyntheticSpace: boolean;
};

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeNfcWithIndexMap(raw: string): {
  nfc: string;
  nfcToRawStart: number[];
  nfcToRawEnd: number[];
} {
  // Segment by Unicode code point (and combining marks) so NFC indices map cleanly back to raw UTF-16 code units
  const clusters: { start: number; end: number; nfc: string }[] = [];
  let i = 0;
  while (i < raw.length) {
    const cp = raw.codePointAt(i)!;
    let next = i + (cp > 0xffff ? 2 : 1);
    while (next < raw.length) {
      const nextCp = raw.codePointAt(next)!;
      if (/\p{M}/u.test(String.fromCodePoint(nextCp))) {
        next += nextCp > 0xffff ? 2 : 1;
      } else {
        break;
      }
    }
    const slice = raw.slice(i, next);
    clusters.push({ start: i, end: next, nfc: slice.normalize('NFC') });
    i = next;
  }

  let nfc = '';
  const nfcToRawStart: number[] = [];
  const nfcToRawEnd: number[] = [];
  for (const cluster of clusters) {
    for (let k = 0; k < cluster.nfc.length; k += 1) {
      nfc += cluster.nfc[k];
      nfcToRawStart.push(cluster.start);
      nfcToRawEnd.push(cluster.end);
    }
  }
  return { nfc, nfcToRawStart, nfcToRawEnd };
}

function applyAffineTransform(
  matrix: number[],
  x: number,
  y: number,
): [number, number] {
  const [a, b, c, d, e, f] = matrix;
  return [a * x + c * y + e, b * x + d * y + f];
}

function spanSliceToQuad(span: SpanGeometry, startChar: number, endChar: number): PdfQuad {
  const len = Math.max(1, span.str.length);
  const s = Math.max(0, Math.min(len, startChar));
  const e = Math.max(s + 1, Math.min(len, endChar));
  const padAlong = Math.max(2.5, span.fontPt * 0.22);
  const d0 = (s / len) * span.advancePt - padAlong;
  const d1 = (e / len) * span.advancePt + padAlong;
  const desc = -span.fontPt * 0.36;
  const asc = span.fontPt * 1.14;

  const pt = (along: number, up: number): [number, number] => [
    span.tx + along * span.ux + up * span.vx,
    span.ty + along * span.uy + up * span.vy,
  ];

  return [pt(d0, desc), pt(d1, desc), pt(d1, asc), pt(d0, asc)];
}

function rectToQuad(rect: [number, number, number, number], padPt = 3): PdfQuad {
  const minX = Math.min(rect[0], rect[2]) - padPt;
  const maxX = Math.max(rect[0], rect[2]) + padPt;
  const minY = Math.min(rect[1], rect[3]) - padPt;
  const maxY = Math.max(rect[1], rect[3]) + padPt;
  return [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
  ];
}

const BIDI_RTL_SCRIPT_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;

function extractSpansForRedaction(rawItems: unknown[]): SpanGeometry[] {
  const spans: SpanGeometry[] = [];
  for (const raw of rawItems) {
    const item = raw as {
      str?: unknown;
      transform?: unknown;
      width?: unknown;
      height?: unknown;
      vertical?: unknown;
      dir?: unknown;
    };
    if (!item || typeof item.str !== 'string' || item.str.length === 0 || !Array.isArray(item.transform)) {
      continue;
    }
    if (item.vertical === true || item.dir === 'ttb') {
      throw new AppError(
        'Document uses vertical writing-mode glyph streams whose redaction geometry cannot be verified safely.',
        422,
        'UNSUPPORTED_VERTICAL_TEXT_FLOW',
      );
    }
    if (item.dir === 'rtl' || BIDI_RTL_SCRIPT_RE.test(item.str)) {
      throw new AppError(
        'Document contains bidirectional right-to-left script runs whose sub-span glyph offsets cannot be verified safely without native shaping metadata.',
        422,
        'UNSUPPORTED_BIDI_TEXT_REDACTION',
      );
    }
    if (item.transform.length < 6) continue;
    const [ta, tb, tc, td, tx, ty] = item.transform.map(Number);
    if (![ta, tb, tc, td, tx, ty].every(Number.isFinite)) {
      throw new AppError('PDF contains malformed text transformation coordinates.', 422, 'INVALID_TEXT_TRANSFORM');
    }

    const scaleX = Math.hypot(ta, tb);
    const scaleY = Math.hypot(tc, td);
    const fontPt = Math.max(6, scaleY || scaleX || 12);

    let ux = 1;
    let uy = 0;
    if (scaleX > 1e-4) {
      ux = ta / scaleX;
      uy = tb / scaleX;
    } else if (scaleY > 1e-4) {
      ux = td / scaleY;
      uy = -tc / scaleY;
    }

    let vx = -uy;
    let vy = ux;
    if (scaleY > 1e-4) {
      const candVx = tc / scaleY;
      const candVy = td / scaleY;
      // Ensure V is not collinear with U on degenerate synthetic transforms
      if (Math.abs(ux * candVx + uy * candVy) < 0.92) {
        vx = candVx;
        vy = candVy;
      }
    }

    const rawW = Number(item.width) || 0;
    const rawH = Number(item.height) || 0;
    const estAdvance = item.str.length * (scaleX || fontPt) * 0.58;
    const advancePt =
      rawW >= fontPt * 0.25
        ? rawW
        : Math.abs(ux) < 0.35 && rawH >= fontPt * 0.5
          ? rawH
          : Math.max(fontPt * 0.4, estAdvance);

    spans.push({
      str: item.str,
      tx,
      ty,
      ux,
      uy,
      vx,
      vy,
      fontPt,
      advancePt,
      along: tx * ux + ty * uy,
      perp: tx * vx + ty * vy,
    });
  }
  return spans;
}

function groupBaselineLines(spans: SpanGeometry[]): { rawText: string; chars: CharRef[]; spans: SpanGeometry[] }[] {
  type Bucket = { ref: SpanGeometry; entries: SpanGeometry[] };
  const buckets: Bucket[] = [];

  for (const span of spans) {
    let matched: Bucket | undefined;
    for (const bucket of buckets) {
      const dot = span.ux * bucket.ref.ux + span.uy * bucket.ref.uy;
      if (dot < 0.985) continue;
      const perpDist = Math.abs(
        (span.tx - bucket.ref.tx) * bucket.ref.vx + (span.ty - bucket.ref.ty) * bucket.ref.vy,
      );
      const tol = Math.max(2.5, Math.max(span.fontPt, bucket.ref.fontPt) * 0.38);
      if (perpDist <= tol) {
        matched = bucket;
        break;
      }
    }
    if (matched) {
      const alongRef = span.tx * matched.ref.ux + span.ty * matched.ref.uy;
      matched.entries.push({ ...span, along: alongRef });
    } else {
      buckets.push({ ref: span, entries: [span] });
    }
  }

  const lines: { rawText: string; chars: CharRef[]; spans: SpanGeometry[] }[] = [];

  for (const bucket of buckets) {
    bucket.entries.sort((a, b) => a.along - b.along);
    let currentSpans: SpanGeometry[] = [];
    let currentText = '';
    let currentChars: CharRef[] = [];

    const flush = () => {
      if (currentSpans.length > 0 && currentText.length > 0) {
        lines.push({ rawText: currentText, chars: currentChars, spans: currentSpans });
      }
      currentSpans = [];
      currentText = '';
      currentChars = [];
    };

    for (const entry of bucket.entries) {
      if (currentSpans.length > 0) {
        const prev = currentSpans[currentSpans.length - 1];
        const maxFont = Math.max(prev.fontPt, entry.fontPt);
        const gap = entry.along - (prev.along + prev.advancePt);
        if (gap > maxFont * 4.0) {
          flush();
        } else if (
          gap > maxFont * 0.22 &&
          !currentText.endsWith(' ') &&
          !entry.str.startsWith(' ')
        ) {
          currentText += ' ';
          currentChars.push({
            spanIdx: currentSpans.length - 1,
            charOffset: Math.max(0, prev.str.length - 1),
            isSyntheticSpace: true,
          });
        }
      }

      const spanIdx = currentSpans.length;
      currentSpans.push(entry);
      for (let c = 0; c < entry.str.length; c += 1) {
        currentText += entry.str[c];
        currentChars.push({ spanIdx, charOffset: c, isSyntheticSpace: false });
      }
    }
    flush();
  }

  return lines;
}

export async function redactPdf(
  file: UploadedFile,
  options: RedactPdfOptions,
): Promise<OutputFile> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }

  const uniqueTerms = Array.from(
    new Set(
      options.terms
        .split(',')
        .map((t) => t.trim().normalize('NFC'))
        .filter(Boolean),
    ),
  );

  if (
    uniqueTerms.length === 0 &&
    !options.redactEmails &&
    !options.redactPhones &&
    !options.redactDigits
  ) {
    throw new AppError(
      'Enter words to redact or enable Email / Phone / ID pattern redaction.',
      400,
      'MISSING_REDACTION_TARGETS',
    );
  }

  const termMatchers = uniqueTerms.map((term) => ({
    term,
    regex: new RegExp(escapeRegExp(term), 'giu'),
    matchedCount: 0,
  }));

  const patternRegexes: RegExp[] = [];
  if (options.redactEmails) {
    patternRegexes.push(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu);
  }
  if (options.redactPhones) {
    patternRegexes.push(/(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3,5}\)?[\s.-]?)\d{3,4}[\s.-]?\d{3,4}/gu);
  }
  if (options.redactDigits) {
    patternRegexes.push(/\b(?:\d[ -]*?){9,16}\b/gu);
  }

  // Inspect catalog layers, page-level XObjects, annotations, and AcroForm values via pdf-lib
  const formFieldValuesByName = new Map<string, string>();
  const pageHasXObjectImageSet = new Set<number>();
  let hasWidgetlessMatchedFormValue = false;
  const UNSUPPORTED_ANNOT_SUBTYPES = new Set([
    '/FileAttachment',
    '/RichMedia',
    '/3D',
    '/Movie',
    '/Sound',
    '/Screen',
    '/Watermark',
    '/Redact',
  ]);
  try {
    const libDoc = await PDFDocument.load(file.buffer);
    if (libDoc.catalog.get(PDFName.of('OCProperties'))) {
      throw new AppError(
        'Documents containing Optional Content Layers (OCG) are rejected because hidden or conditional layers cannot be verified safely for permanent redaction.',
        422,
        'UNSUPPORTED_OCG_LAYERS',
      );
    }

    const libPages = libDoc.getPages();
    for (let idx = 0; idx < libPages.length; idx += 1) {
      const pNode = libPages[idx].node;
      const resources = pNode.Resources();
      const xObjects = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
      if (xObjects) {
        for (const [, rawRef] of xObjects.entries()) {
          const resolved = libDoc.context.lookup(rawRef);
          const dict =
            resolved instanceof PDFDict
              ? resolved
              : resolved instanceof PDFRawStream || resolved instanceof PDFStream
                ? resolved.dict
                : undefined;
          const subtype = dict ? String(dict.lookup(PDFName.of('Subtype')) ?? '') : '';
          if (subtype === '/Image') {
            pageHasXObjectImageSet.add(idx + 1);
          } else if (subtype === '/Form') {
            throw new AppError(
              `Page ${idx + 1} contains nested Form XObject content streams whose transformations and clipping regions cannot be verified safely for permanent redaction.`,
              422,
              'UNSUPPORTED_FORM_XOBJECT',
            );
          }
        }
      }

      const annots = pNode.lookupMaybe(PDFName.of('Annots'), PDFArray);
      if (annots) {
        for (let aIdx = 0; aIdx < annots.size(); aIdx += 1) {
          const aObj = libDoc.context.lookup(annots.get(aIdx));
          if (aObj instanceof PDFDict) {
            const sub = String(aObj.lookup(PDFName.of('Subtype')) ?? '');
            if (UNSUPPORTED_ANNOT_SUBTYPES.has(sub)) {
              throw new AppError(
                `Page ${idx + 1} contains an unsupported annotation type (${sub}) that cannot be verified for complete redaction.`,
                422,
                'UNSUPPORTED_ANNOTATION_STRUCTURE',
              );
            }
          }
        }
      }
    }

    const form = libDoc.getForm();
    for (const field of form.getFields()) {
      const name = field.getName();
      const rawVal =
        typeof (field as unknown as { getText?: () => string | undefined }).getText === 'function'
          ? ((field as unknown as { getText: () => string | undefined }).getText() ?? '')
          : '';
      if (!rawVal) continue;
      formFieldValuesByName.set(name, rawVal);
      const valNfc = rawVal.normalize('NFC');
      let matched = false;
      for (const tm of termMatchers) {
        tm.regex.lastIndex = 0;
        if (tm.regex.test(valNfc)) {
          tm.matchedCount += 1;
          matched = true;
        }
      }
      for (const pr of patternRegexes) {
        pr.lastIndex = 0;
        if (pr.test(valNfc)) matched = true;
      }
      const widgets = field.acroField.getWidgets();
      if (matched && widgets.length === 0) {
        hasWidgetlessMatchedFormValue = true;
      }
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err instanceof EncryptedPDFError) {
      throw new AppError('Password-protected PDFs cannot be redacted while encrypted.', 422, 'ENCRYPTED_PDF');
    }
    throw new AppError('Could not verify the document structure for permanent redaction.', 422, 'UNVERIFIED_REDACTION_STRUCTURE');
  }

  const renderBudget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);
  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory(renderBudget);
  let source;
  try {
    source = await pdfjs.getDocument(pdfjsDocParams(file.buffer, { canvasFactory: factory })).promise;
  } catch (err: unknown) {
    if (err instanceof AppError) throw err;
    const errName = (err as { name?: string })?.name ?? '';
    if (errName === 'PasswordException') {
      throw new AppError(
        'Password-protected PDFs cannot be redacted while encrypted.',
        422,
        'ENCRYPTED_PDF',
      );
    }
    throw new AppError('Could not read this PDF for redaction.', 422, 'UNREADABLE_PDF');
  }

  if (source.numPages === 0) throw new AppError('This PDF has no pages.', 422, 'EMPTY_PDF');
  if (source.numPages > 80) {
    throw new AppError('Permanent redaction supports up to 80 pages.', 413, 'TOO_MANY_PAGES');
  }

  const ops = pdfjs.OPS ?? {};
  const imageOpCodes = new Set<number>(
    [
      ops.paintImageXObject,
      ops.paintInlineImageXObject,
      ops.paintImageXObjectRepeat,
      ops.paintImageMaskXObject,
      ops.paintImageMaskXObjectGroup,
      ops.paintImageMaskXObjectRepeat,
      ops.paintJpegXObject,
    ].filter((code): code is number => typeof code === 'number'),
  );
  const textRenderModeOp =
    typeof ops.setTextRenderingMode === 'number' ? ops.setTextRenderingMode : -1;

  type PagePlan = {
    pageNum: number;
    quads: PdfQuad[];
  };
  const pagePlans: PagePlan[] = [];
  let totalVisualMatches = hasWidgetlessMatchedFormValue ? 1 : 0;

  // Phase 1: Locate all redaction regions and reject unsupported image-only/scanned pages BEFORE producing output
  for (let pageNum = 1; pageNum <= source.numPages; pageNum += 1) {
    renderBudget.assertWithinDeadline();
    const page = await source.getPage(pageNum);
    validatePdfViewBox(page.view);

    const [textContent, rawAnnotations, opList] = await Promise.all([
      page.getTextContent(),
      page.getAnnotations({ intent: 'display' }),
      page.getOperatorList(),
    ]);

    const hasRasterImage =
      pageHasXObjectImageSet.has(pageNum) ||
      (Array.isArray(opList?.fnArray) &&
        opList.fnArray.some((fn: number) => imageOpCodes.has(fn)));

    if (textRenderModeOp >= 0 && Array.isArray(opList?.fnArray) && Array.isArray(opList?.argsArray)) {
      for (let opIdx = 0; opIdx < opList.fnArray.length; opIdx += 1) {
        if (opList.fnArray[opIdx] === textRenderModeOp) {
          const trMode = Number(opList.argsArray[opIdx]?.[0] ?? 0);
          if (trMode >= 3 || trMode < 0 || !Number.isInteger(trMode)) {
            await source.destroy?.().catch(() => undefined);
            throw new AppError(
              `Page ${pageNum} uses invisible or clipping text rendering mode (Tr=${trMode}) that cannot be verified safely for permanent redaction.`,
              422,
              'UNSUPPORTED_TEXT_RENDER_MODE',
            );
          }
        }
      }
    }

    const spans = extractSpansForRedaction(Array.isArray(textContent?.items) ? textContent.items : []);
    const pageQuads: PdfQuad[] = [];

    // Inspect annotations (AcroForm Widgets, FreeText, Sticky Notes, Stamps, Popups)
    let hasAnnotationText = false;
    for (const ann of Array.isArray(rawAnnotations) ? rawAnnotations : []) {
      const candidateStrings: string[] = [];
      if (typeof ann.fieldValue === 'string' && ann.fieldValue.trim()) {
        candidateStrings.push(ann.fieldValue);
      } else if (Array.isArray(ann.fieldValue)) {
        for (const v of ann.fieldValue) {
          if (typeof v === 'string' && v.trim()) candidateStrings.push(v);
        }
      }
      if (typeof ann.fieldName === 'string' && formFieldValuesByName.has(ann.fieldName)) {
        candidateStrings.push(formFieldValuesByName.get(ann.fieldName)!);
      }
      if (typeof ann.contentsObj?.str === 'string' && ann.contentsObj.str.trim()) {
        candidateStrings.push(ann.contentsObj.str);
      } else if (typeof ann.contents === 'string' && ann.contents.trim()) {
        candidateStrings.push(ann.contents);
      }
      if (typeof ann.buttonValue === 'string' && ann.buttonValue.trim()) {
        candidateStrings.push(ann.buttonValue);
      }

      if (candidateStrings.length > 0) hasAnnotationText = true;

      let annMatched = false;
      for (const rawCandidate of candidateStrings) {
        const candNfc = rawCandidate.normalize('NFC');
        for (const tm of termMatchers) {
          tm.regex.lastIndex = 0;
          const matches = [...candNfc.matchAll(tm.regex)];
          if (matches.length > 0) {
            tm.matchedCount += matches.length;
            annMatched = true;
          }
        }
        for (const pr of patternRegexes) {
          pr.lastIndex = 0;
          if ([...candNfc.matchAll(pr)].length > 0) {
            annMatched = true;
          }
        }
      }

      if (annMatched) {
        if (!Array.isArray(ann.rect) || ann.rect.length < 4) {
          throw new AppError(
            'Matched annotation lacks valid bounding coordinates for safe redaction.',
            422,
            'UNSUPPORTED_ANNOTATION_STRUCTURE',
          );
        }
        const rect = ann.rect.map(Number) as [number, number, number, number];
        if (!rect.every(Number.isFinite)) {
          throw new AppError(
            'Matched annotation has invalid coordinates.',
            422,
            'UNSUPPORTED_ANNOTATION_STRUCTURE',
          );
        }
        pageQuads.push(rectToQuad(rect, 3));
        totalVisualMatches += 1;
      }
    }

    if (hasRasterImage && spans.length === 0 && !hasAnnotationText) {
      await source.destroy?.().catch(() => undefined);
      throw new AppError(
        `Page ${pageNum} is a scanned or image-only page without selectable text. Redaction was aborted because text embedded inside images cannot be verified or removed without OCR.`,
        422,
        'SCANNED_PDF_NOT_SUPPORTED',
      );
    }

    if (hasRasterImage) {
      await source.destroy?.().catch(() => undefined);
      throw new AppError(
        `Page ${pageNum} contains both digital text/forms and embedded raster images. Because sensitive text inside embedded images cannot be verified without OCR redaction, mixed-content documents are rejected fail-closed.`,
        422,
        'UNSUPPORTED_MIXED_CONTENT_REDACTION',
      );
    }

    // Reconstruct logical lines across split spans & adjacent rendering elements
    const lines = groupBaselineLines(spans);
    const collectMatchesOnLine = (
      line: { rawText: string; chars: CharRef[]; spans: SpanGeometry[] },
      regex: RegExp,
      onMatchCount?: (count: number) => void,
    ) => {
      const { nfc, nfcToRawStart, nfcToRawEnd } = normalizeNfcWithIndexMap(line.rawText);
      if (!nfc) return;
      regex.lastIndex = 0;
      const matches = [...nfc.matchAll(regex)];
      if (matches.length === 0) return;
      onMatchCount?.(matches.length);

      for (const m of matches) {
        if (m.index === undefined || m[0].length === 0) continue;
        const nfcStart = m.index;
        const nfcEnd = m.index + m[0].length - 1;
        const rawStart = nfcToRawStart[nfcStart] ?? 0;
        const rawEndExclusive = nfcToRawEnd[nfcEnd] ?? line.rawText.length;

        const spanRanges = new Map<number, { min: number; max: number }>();
        for (let r = rawStart; r < rawEndExclusive && r < line.chars.length; r += 1) {
          const ref = line.chars[r];
          if (ref.isSyntheticSpace) continue;
          const existing = spanRanges.get(ref.spanIdx);
          if (existing) {
            existing.min = Math.min(existing.min, ref.charOffset);
            existing.max = Math.max(existing.max, ref.charOffset + 1);
          } else {
            spanRanges.set(ref.spanIdx, { min: ref.charOffset, max: ref.charOffset + 1 });
          }
        }

        for (const [spanIdx, range] of spanRanges.entries()) {
          pageQuads.push(spanSliceToQuad(line.spans[spanIdx], range.min, range.max));
          totalVisualMatches += 1;
        }
      }
    };

    for (const line of lines) {
      for (const tm of termMatchers) {
        collectMatchesOnLine(line, tm.regex, (count) => {
          tm.matchedCount += count;
        });
      }
      for (const pr of patternRegexes) {
        collectMatchesOnLine(line, pr);
      }
    }

    pagePlans.push({ pageNum, quads: pageQuads });
  }

  // Refuse to return a falsely "redacted" document if any requested target could not be located
  const unlocatedTerms = termMatchers.filter((tm) => tm.matchedCount === 0).map((tm) => tm.term);
  if (unlocatedTerms.length > 0 || totalVisualMatches === 0) {
    await source.destroy?.().catch(() => undefined);
    throw new AppError(
      'Requested sensitive content could not be located in selectable PDF text or form fields (it may be absent, embedded inside an image, or vector-outlined). Redaction aborted to prevent unverified disclosure.',
      422,
      'REDACTION_TARGET_NOT_FOUND',
    );
  }

  // Phase 2: Rasterize pages into a clean new PDF (destroying all source streams, metadata, attachments, OCGs, and revisions)
  const out = await PDFDocument.create();
  const scale = 150 / 72;

  for (const plan of pagePlans) {
    const page = await source.getPage(plan.pageNum);
    const ptView = page.getViewport({ scale: 1 });
    const renderView = page.getViewport({ scale });
    const dims = renderBudget.reserveCanvas(renderView.width, renderView.height);
    const canvas = createCanvas(dims.width, dims.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({
      canvasContext: ctx,
      viewport: renderView,
      canvasFactory: factory,
      background: '#ffffff',
    }).promise;

    // Burn solid black polygons using exact viewport affine transformation (handles /Rotate, MediaBox offsets & rotated text)
    ctx.fillStyle = '#000000';
    const vTransform = renderView.transform as number[];
    for (const quad of plan.quads) {
      const pts = quad.map(([px, py]) => applyAffineTransform(vTransform, px, py));
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      ctx.lineTo(pts[1][0], pts[1][1]);
      ctx.lineTo(pts[2][0], pts[2][1]);
      ctx.lineTo(pts[3][0], pts[3][1]);
      ctx.closePath();
      ctx.fill();
    }

    const jpg = await safeSharp(canvas.toBuffer('image/png'))
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 88, mozjpeg: true })
      .toBuffer();
    const embedded = await out.embedJpg(jpg);
    const outPage = out.addPage([ptView.width, ptView.height]);
    outPage.drawImage(embedded, { x: 0, y: 0, width: ptView.width, height: ptView.height });
  }

  await source.destroy?.().catch(() => undefined);
  out.setTitle('Redacted Document');
  out.setProducer('PDFly');
  return {
    name: `${baseName(file.originalname)}-redacted.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await out.save({ useObjectStreams: true })),
  };
}

async function extractLinesPerPage(buffer: Buffer): Promise<string[][]> {
  const budget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);
  const pdfjs = await getPdfjs();
  const doc = await pdfjs.getDocument(pdfjsDocParams(buffer)).promise;
  try {
    if (doc.numPages > MAX_PDF_PAGES) {
      throw new AppError(`PDFs with more than ${MAX_PDF_PAGES} pages are not supported.`, 413, 'TOO_MANY_PAGES');
    }
    const pages: string[][] = [];
    let totalBytes = 0;
    for (let p = 1; p <= doc.numPages; p += 1) {
      budget.assertWithinDeadline();
      const page = await doc.getPage(p);
      validatePdfViewBox(page.view);
      const content = await page.getTextContent();
      const lineMap = new Map<number, string[]>();
      for (const item of content.items) {
        if (!item || typeof item.str !== 'string' || !item.str.trim() || !Array.isArray(item.transform)) continue;
        totalBytes += Buffer.byteLength(item.str, 'utf8');
        if (totalBytes > MAX_EXTRACTED_TEXT_BYTES) {
          throw new AppError('Extracted document text exceeds safe memory bounds.', 413, 'TEXT_LIMIT_EXCEEDED');
        }
        const yBucket = Math.round(Number(item.transform[5]) / 4) * 4;
        const list = lineMap.get(yBucket) ?? [];
        list.push(item.str.trim());
        lineMap.set(yBucket, list);
      }
      const sortedYs = [...lineMap.keys()].sort((a, b) => b - a);
      pages.push(sortedYs.map((y) => (lineMap.get(y) ?? []).join(' ').trim()).filter(Boolean));
    }
    return pages;
  } finally {
    await doc.destroy?.().catch(() => undefined);
  }
}

export async function comparePdfs(files: UploadedFile[]): Promise<OutputFile> {
  assert(files.length >= 2, 'Upload two PDF files to compare.');
  if (!hasSignature(files[0].buffer, 'pdf') || !hasSignature(files[1].buffer, 'pdf')) {
    throw new AppError('Both uploaded files must be valid PDFs.', 415, 'INVALID_PDF');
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
    `Document A (${pagesA.length} pages)   vs   Document B (${pagesB.length} pages)`,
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
    if (!loaded.isEncrypted && loaded.getPageCount() > 0 && loaded.getPageCount() <= MAX_PDF_PAGES) {
      for (let i = 0; i < loaded.getPageCount(); i += 1) {
        const media = loaded.getPage(i).getMediaBox();
        validatePdfViewBox([media.x, media.y, media.x + media.width, media.y + media.height]);
      }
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
  } catch (err) {
    if (err instanceof AppError && (err.status === 413 || err.code === 'INVALID_PAGE_DIMENSIONS')) {
      throw err;
    }
    /* Fall through to deep stream recovery */
  }

  const renderBudget = new RenderBudgetTracker(undefined, config.jobTimeoutMs);
  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory(renderBudget);
  let source;
  try {
    source = await pdfjs.getDocument({
      data: new Uint8Array(file.buffer),
      stopAtErrors: false,
      canvasFactory: factory,
      useSystemFonts: true,
    }).promise;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('This file is too severely damaged to recover any PDF pages.', 422, 'CORRUPT_PDF');
  }

  if (source.numPages === 0) {
    throw new AppError('No recoverable pages were found in this PDF.', 422, 'EMPTY_PDF');
  }

  const out = await PDFDocument.create();
  const scale = 150 / 72;
  for (let p = 1; p <= Math.min(source.numPages, 80); p += 1) {
    try {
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
      const jpg = await safeSharp(canvas.toBuffer('image/png')).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
      const img = await out.embedJpg(jpg);
      const outPage = out.addPage([ptView.width, ptView.height]);
      outPage.drawImage(img, { x: 0, y: 0, width: ptView.width, height: ptView.height });
    } catch (err) {
      if (err instanceof AppError && (err.status === 413 || err.status === 408 || err.code === 'INVALID_PAGE_DIMENSIONS')) {
        throw err;
      }
      /* Skip unrecoverable corrupt page */
    }
  }

  if (out.getPageCount() === 0) {
    throw new AppError('No pages could be salvaged from this file.', 422, 'CORRUPT_PDF');
  }
  out.setProducer('PDFly Repair Engine');
  return {
    name: `${baseName(file.originalname)}-repaired.pdf`,
    mime: 'application/pdf',
    data: Buffer.from(await out.save({ useObjectStreams: true })),
  };
}

/**
 * Temporary PDF/A Safety Gate (Directive 003 Task 6):
 * Route and signature are preserved for future remediation, while non-compliant XMP-only PDF/A
 * generation is strictly disabled on the backend until full font embedding, ICC OutputIntents,
 * transparency normalization, and independent veraPDF validation pass.
 */
export async function pdfToPdfA(
  file: UploadedFile,
  options: { title?: string; author?: string },
): Promise<OutputFile> {
  void file;
  void options;
  throw new AppError(
    'PDF to PDF/A conversion is temporarily unavailable while full ISO 19005 archival compliance (font embedding, ICC OutputIntents, and veraPDF validation) is being completed.',
    503,
    'PDFA_TEMPORARILY_DISABLED',
  );
}
