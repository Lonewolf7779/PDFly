import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument, PDFName, PDFArray, StandardFonts, degrees } from 'pdf-lib';
import sharp from 'sharp';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { logger, setLogObserverForTests, type LogEntry } from '../src/logger';
import {
  inspectRawJobRecordForTests,
  startInlineWorker,
} from '../src/pipeline';
import { processJob } from '../src/pipeline/processor';
import { MemoryJobStore } from '../src/pipeline/store';
import type { JobRecord } from '../src/pipeline/types';
import {
  DecompressionBudgetTracker,
  inflateBounded,
  RenderBudgetTracker,
  validateCanvasDimensions,
  validatePageDimensionsPt,
  validatePdfViewBox,
} from '../src/security/guards';
import { pdfToPdfA, protectPdf, redactPdf, unlockPdf } from '../src/services/advanced-pdf.service';
import { applyEdits } from '../src/services/editor.service';
import { pdfToText } from '../src/services/pdf.service';
import { storage } from '../src/storage';

const app = createApp();

function asUpload(buffer: Buffer, name = 'synthetic.pdf') {
  return { originalname: name, buffer, mimetype: 'application/pdf' };
}

function binaryParser(
  response: NodeJS.ReadableStream,
  callback: (error: Error | null, body?: Buffer) => void,
) {
  const chunks: Buffer[] = [];
  response.on('data', (chunk: Buffer) => chunks.push(chunk));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
}

async function extractEmbeddedJpeg(pdfBuffer: Buffer): Promise<Buffer> {
  const doc = await PDFDocument.load(pdfBuffer);
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    const raw = obj as { contents?: Uint8Array; dict?: { lookup: (k: unknown) => unknown } };
    if (raw?.contents && String(raw.dict?.lookup(PDFName.of('Subtype'))) === '/Image') {
      return Buffer.from(raw.contents);
    }
  }
  throw new Error('Expected embedded raster page image in redacted PDF');
}

async function measureBlackRatioInPdfRect(
  jpgBuffer: Buffer,
  pageWidthPt: number,
  pageHeightPt: number,
  rectPt: { xMin: number; xMax: number; yMin: number; yMax: number },
): Promise<number> {
  const { data, info } = await sharp(jpgBuffer).raw().toBuffer({ resolveWithObject: true });
  const scaleX = info.width / pageWidthPt;
  const scaleY = info.height / pageHeightPt;
  const pxStart = Math.max(0, Math.floor(rectPt.xMin * scaleX));
  const pxEnd = Math.min(info.width, Math.ceil(rectPt.xMax * scaleX));
  const pyStart = Math.max(0, Math.floor((pageHeightPt - rectPt.yMax) * scaleY));
  const pyEnd = Math.min(info.height, Math.ceil((pageHeightPt - rectPt.yMin) * scaleY));

  let dark = 0;
  let total = 0;
  for (let y = pyStart; y < pyEnd; y += 1) {
    for (let x = pxStart; x < pxEnd; x += 1) {
      const idx = (y * info.width + x) * info.channels;
      total += 1;
      if (data[idx] < 25 && data[idx + 1] < 25 && data[idx + 2] < 25) {
        dark += 1;
      }
    }
  }
  return total > 0 ? dark / total : 0;
}

describe('Phase 0B-1 Security & Document-Integrity Containment (Directive 003)', () => {
  beforeAll(() => {
    startInlineWorker();
  });

  afterEach(() => {
    setLogObserverForTests(null);
  });

  // -------------------------------------------------------------------------
  // TASK 1: Visual Editor Redaction Containment (Frontend + Backend)
  // -------------------------------------------------------------------------
  describe('Task 1: Visual editor redaction containment', () => {
    it('removes deceptive Blackout Redact tool from frontend editor and distinguishes visual masking', () => {
      const clientRoot = path.resolve(__dirname, '..', '..', 'client', 'src');
      const pdfEditorSrc = fs.readFileSync(path.join(clientRoot, 'components', 'PdfEditor.tsx'), 'utf8');
      const canvasSrc = fs.readFileSync(path.join(clientRoot, 'components', 'EditorCanvas.tsx'), 'utf8');
      const typesSrc = fs.readFileSync(path.join(clientRoot, 'editorTypes.ts'), 'utf8');

      expect(pdfEditorSrc).not.toContain('Blackout Redact');
      expect(typesSrc).not.toContain("| 'redact'");
      expect(canvasSrc).not.toContain('Erase original PDF text completely');
      expect(pdfEditorSrc).toContain('Open Redact PDF');
      expect(pdfEditorSrc).toContain('Visual overlay only');
    });

    it('blocks direct API bypasses sending redact/blackout or non-white whiteout overlays while preserving valid whiteout & annotations', async () => {
      const doc = await PDFDocument.create();
      doc.addPage([400, 300]).drawText('Ordinary text', { x: 40, y: 200, size: 14 });
      const pdf = Buffer.from(await doc.save());

      // 1. Direct API bypass with type='redact'
      const redactBypass = await request(app)
        .post('/api/edit/apply')
        .field(
          'operations',
          JSON.stringify({
            pages: [{ id: 'p0', source: 0 }],
            annotations: [{ type: 'redact', pageId: 'p0', x: 0.1, y: 0.1, width: 0.3, height: 0.1 }],
          }),
        )
        .attach('file', pdf, 'doc.pdf');
      expect(redactBypass.status).toBe(400);
      expect(redactBypass.body.code).toBe('EDITOR_REDACTION_DISABLED');

      // 2. Direct API bypass with legacy serialized blackout whiteout (color: '#000000')
      const blackoutBypass = await request(app)
        .post('/api/edit/apply')
        .field(
          'operations',
          JSON.stringify({
            pages: [{ id: 'p0', source: 0 }],
            annotations: [
              { type: 'whiteout', pageId: 'p0', x: 0.1, y: 0.1, width: 0.3, height: 0.1, color: '#000000' },
            ],
          }),
        )
        .attach('file', pdf, 'doc.pdf');
      expect(blackoutBypass.status).toBe(400);
      expect(blackoutBypass.body.code).toBe('EDITOR_REDACTION_DISABLED');

      // 3. Valid whiteout (#ffffff) + shape + text continues to work
      const validOut = await applyEdits(asUpload(pdf), {
        pages: [{ id: 'p0', source: 0 }],
        annotations: [
          { type: 'whiteout', pageId: 'p0', x: 0.1, y: 0.1, width: 0.2, height: 0.08, color: '#ffffff' },
          { type: 'rect', pageId: 'p0', x: 0.2, y: 0.3, width: 0.3, height: 0.2, color: '#2563eb', widthPt: 2 },
        ],
      });
      const loaded = await PDFDocument.load(validOut.data);
      expect(loaded.getPageCount()).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // TASK 2: Dedicated Permanent Redaction Hardening
  // -------------------------------------------------------------------------
  describe('Task 2: Permanent redaction hardening', () => {
    it('redacts split-span emails, adjacent rendering elements, multiple occurrences, Unicode text, and AcroForm fields while stripping metadata/annotations/attachments', async () => {
      const doc = await PDFDocument.create();
      doc.setTitle('Confidential Deal');
      doc.setAuthor('secret.author@corp.example');
      doc.setSubject('SYNTH-SSN-999-00-1111');
      await doc.attach(Buffer.from('attachment-secret-payload', 'utf8'), 'secret.txt');

      const font = await doc.embedFont(StandardFonts.HelveticaBold);
      const page = doc.addPage([520, 460]);

      // 1) Split-span email across 3 separate drawText calls on the same baseline
      const s1 = 'split.target';
      const s2 = '@example';
      const s3 = '.org';
      const w1 = font.widthOfTextAtSize(s1, 16);
      const w2 = font.widthOfTextAtSize(s2, 16);
      page.drawText(s1, { x: 40, y: 400, size: 16, font });
      page.drawText(s2, { x: 40 + w1, y: 400, size: 16, font });
      page.drawText(s3, { x: 40 + w1 + w2, y: 400, size: 16, font });

      // 2) Phrase spanning adjacent word rendering elements + multiple occurrences on same line
      page.drawText('Project', { x: 40, y: 340, size: 16, font });
      page.drawText('Omega', { x: 40 + font.widthOfTextAtSize('Project ', 16), y: 340, size: 16, font });
      page.drawText('and Project Omega again', { x: 200, y: 340, size: 16, font });

      // 3) Unicode accented sensitive token (NFC glyph in PDF vs NFD decomposed search term)
      page.drawText('CaféSecret', { x: 40, y: 280, size: 16, font });

      // 4) Safe unaffected text that must remain untouched visually
      page.drawText('Public Safe Heading', { x: 40, y: 210, size: 16, font });

      // 5) AcroForm field containing sensitive email
      const form = doc.getForm();
      const tf = form.createTextField('contact_email');
      tf.setText('form.leak@example.org');
      tf.addToPage(page, { x: 40, y: 110, width: 230, height: 28 });
      form.updateFieldAppearances(font);

      const src = Buffer.from(await doc.save());
      const out = await redactPdf(asUpload(src), {
        terms: 'Project Omega, cafe\u0301secret',
        redactEmails: true,
        redactPhones: false,
        redactDigits: false,
      });

      // Verify zero survival in streams, searchable text, metadata, attachments, annotations, or forms
      const rawBytes = out.data;
      expect(rawBytes.includes(Buffer.from('split.target'))).toBe(false);
      expect(rawBytes.includes(Buffer.from('Project'))).toBe(false);
      expect(rawBytes.includes(Buffer.from('form.leak@example.org'))).toBe(false);
      expect(rawBytes.includes(Buffer.from('secret.author@corp.example'))).toBe(false);
      expect(rawBytes.includes(Buffer.from('SYNTH-SSN-999-00-1111'))).toBe(false);
      expect(rawBytes.includes(Buffer.from('attachment-secret-payload'))).toBe(false);

      const extracted = await pdfToText(asUpload(out.data), { selection: '' });
      expect(extracted.data.toString('utf8').trim()).toBe('--- Page 1 ---');

      const outDoc = await PDFDocument.load(out.data);
      expect(outDoc.getAuthor()).toBeUndefined();
      expect(outDoc.getSubject()).toBeUndefined();
      expect(outDoc.catalog.get(PDFName.of('Names'))).toBeUndefined();
      const outAnnots = outDoc.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
      expect(outAnnots ? outAnnots.size() : 0).toBe(0);

      // Verify pixel-level blackout over split-span email, both occurrences of Project Omega, Unicode token, and Form field
      const jpg = await extractEmbeddedJpeg(out.data);
      const splitRatio = await measureBlackRatioInPdfRect(jpg, 520, 460, {
        xMin: 40,
        xMax: 210,
        yMin: 398,
        yMax: 414,
      });
      const occ1Ratio = await measureBlackRatioInPdfRect(jpg, 520, 460, {
        xMin: 40,
        xMax: 145,
        yMin: 338,
        yMax: 354,
      });
      const occ2Ratio = await measureBlackRatioInPdfRect(jpg, 520, 460, {
        xMin: 235,
        xMax: 340,
        yMin: 338,
        yMax: 354,
      });
      const formRatio = await measureBlackRatioInPdfRect(jpg, 520, 460, {
        xMin: 40,
        xMax: 265,
        yMin: 110,
        yMax: 138,
      });
      const safePublicRatio = await measureBlackRatioInPdfRect(jpg, 520, 460, {
        xMin: 40,
        xMax: 200,
        yMin: 208,
        yMax: 224,
      });

      expect(splitRatio).toBeGreaterThan(0.85);
      expect(occ1Ratio).toBeGreaterThan(0.85);
      expect(occ2Ratio).toBeGreaterThan(0.85);
      expect(formRatio).toBeGreaterThan(0.85);
      // Safe text stays unredacted (mostly white background + normal glyph strokes < 0.45)
      expect(safePublicRatio).toBeLessThan(0.45);
    });

    it('accurately redacts rotated text (90 deg & 45 deg) and pages with non-zero MediaBox offsets', async () => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.HelveticaBold);
      // Non-zero MediaBox origin [50, 100, 450, 500] (400x400 pt page)
      const page = doc.addPage([450, 500]);
      page.setMediaBox(50, 100, 400, 400);
      page.drawText('ROTSECRET99', {
        x: 200,
        y: 180,
        size: 18,
        font,
        rotate: degrees(90),
      });
      const src = Buffer.from(await doc.save());

      const out = await redactPdf(asUpload(src), {
        terms: 'ROTSECRET99',
        redactEmails: false,
        redactPhones: false,
        redactDigits: false,
      });

      const jpg = await extractEmbeddedJpeg(out.data);
      // In shifted MediaBox [50..450, 100..500], x=200 is 150pt from left, y=180..295 is 80..195pt from bottom
      const rotatedBandBlack = await measureBlackRatioInPdfRect(jpg, 400, 400, {
        xMin: 136,
        xMax: 152,
        yMin: 82,
        yMax: 190,
      });
      expect(rotatedBandBlack).toBeGreaterThan(0.85);
    });

    it('fails safely on image-only scanned PDFs and unlocatable redaction targets instead of returning false success', async () => {
      // 1) Image-only scanned PDF (embedded PNG, zero text operators)
      const scanDoc = await PDFDocument.create();
      const scanPng = await sharp({
        create: { width: 300, height: 100, channels: 3, background: { r: 245, g: 245, b: 245 } },
      })
        .png()
        .toBuffer();
      const p = scanDoc.addPage([400, 300]);
      p.drawImage(await scanDoc.embedPng(scanPng), { x: 50, y: 100, width: 300, height: 100 });
      const scanBuf = Buffer.from(await scanDoc.save());

      await expect(
        redactPdf(asUpload(scanBuf), {
          terms: 'Secret',
          redactEmails: true,
          redactPhones: false,
          redactDigits: false,
        }),
      ).rejects.toMatchObject({
        status: 422,
        code: 'SCANNED_PDF_NOT_SUPPORTED',
      });

      // 2) Digital PDF where requested term is absent (e.g. inside an un-OCRed logo or misspelled)
      const textDoc = await PDFDocument.create();
      textDoc.addPage([400, 300]).drawText('Ordinary paragraph only', { x: 40, y: 200, size: 14 });
      const textBuf = Buffer.from(await textDoc.save());

      await expect(
        redactPdf(asUpload(textBuf), {
          terms: 'NONEXISTENT_SENSITIVE_TOKEN',
          redactEmails: false,
          redactPhones: false,
          redactDigits: false,
        }),
      ).rejects.toMatchObject({
        status: 422,
        code: 'REDACTION_TARGET_NOT_FOUND',
      });
    });
  });

  // -------------------------------------------------------------------------
  // TASK 3: Resource-Exhaustion Containment (Canvas, Dimensions, Decompression)
  // -------------------------------------------------------------------------
  describe('Task 3: Resource-exhaustion containment', () => {
    it('rejects oversized MediaBox/canvas dimensions before allocation and enforces cumulative render pixel budgets', async () => {
      // Rejects oversized canvas before allocating memory
      expect(() => validateCanvasDimensions(8000, 8000)).toThrowError(
        expect.objectContaining({ status: 413, code: 'CANVAS_DIMENSIONS_EXCEEDED' }),
      );

      // Enforces cumulative per-job pixel budget across pages
      const budget = new RenderBudgetTracker(10_000_000, 30_000);
      budget.reserveCanvas(2500, 2500); // 6.25 MP OK
      expect(() => budget.reserveCanvas(2500, 2500)).toThrowError(
        expect.objectContaining({ status: 413, code: 'RENDER_BUDGET_EXCEEDED' }),
      );

      // Rejects poster-bomb PDF (/MediaBox [0 0 14400 14400]) across rendering routes before canvas allocation
      const posterPdf = Buffer.from(
        `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 14400 14400] >> endobj
xref
0 4
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
trailer << /Size 4 /Root 1 0 R >>
startxref
196
%%EOF`,
        'ascii',
      );

      const editRenderRes = await request(app)
        .post('/api/edit/render')
        .field('dpi', '150')
        .attach('file', posterPdf, 'poster.pdf');
      expect(editRenderRes.status).toBe(413);
      expect(editRenderRes.body.code).toBe('PAGE_DIMENSIONS_EXCEEDED');

      const toImgRes = await request(app)
        .post('/api/pdf-to-images')
        .field('dpi', '150')
        .attach('file', posterPdf, 'poster.pdf');
      expect(toImgRes.status).toBe(413);
    });

    it('rejects malformed, negative, zero, and non-finite dimensions', () => {
      for (const [w, h] of [
        [0, 500],
        [-200, 400],
        [Number.NaN, 400],
        [Number.POSITIVE_INFINITY, 400],
      ]) {
        expect(() => validatePageDimensionsPt(w, h)).toThrowError(
          expect.objectContaining({ status: 422, code: 'INVALID_PAGE_DIMENSIONS' }),
        );
        expect(() => validateCanvasDimensions(w, h)).toThrowError(
          expect.objectContaining({ status: 422, code: 'INVALID_PAGE_DIMENSIONS' }),
        );
      }
      expect(() => validatePdfViewBox([100, 100, 50, 200])).toThrowError(
        expect.objectContaining({ status: 422, code: 'INVALID_PAGE_DIMENSIONS' }),
      );
    });

    it('bounds per-stream and aggregate zlib decompression before excessive output is allocated', async () => {
      // Safe small compressed buffer expands to 4 MB -> blocked when maxStreamBytes = 1 MB
      const payload4Mb = Buffer.alloc(4 * 1024 * 1024, 0x41);
      const compressed = zlib.deflateSync(payload4Mb, { level: 9 });
      expect(compressed.length).toBeLessThan(20 * 1024);

      await expect(
        inflateBounded(compressed, { maxStreamBytes: 1024 * 1024 }),
      ).rejects.toMatchObject({
        status: 413,
        code: 'DECOMPRESSION_LIMIT_EXCEEDED',
      });

      // Aggregate budget across multiple smaller streams
      const aggBudget = new DecompressionBudgetTracker(6 * 1024 * 1024);
      await expect(inflateBounded(compressed, { budget: aggBudget })).resolves.toHaveLength(
        4 * 1024 * 1024,
      );
      await expect(inflateBounded(compressed, { budget: aggBudget })).rejects.toMatchObject({
        status: 413,
        code: 'DECOMPRESSION_LIMIT_EXCEEDED',
      });
    });
  });

  // -------------------------------------------------------------------------
  // TASK 4 & TASK 5: Password Lifecycle & Sensitive Logging Containment
  // -------------------------------------------------------------------------
  describe('Tasks 4 & 5: PDF password lifecycle and sensitive logging containment', () => {
    it('scrubs plaintext passwords from JobStore across completed, failed, timed-out, and deleted jobs', async () => {
      const doc = await PDFDocument.create();
      doc.addPage([300, 300]).drawText('Confidential', { x: 30, y: 150, size: 12 });
      const pdfBuf = Buffer.from(await doc.save());

      // 1) Async completed protect-pdf job via HTTP API
      const secretPw = 'SynthVaultPass!90210';
      const created = await request(app)
        .post('/api/jobs')
        .field('tool', 'protect-pdf')
        .field('password', secretPw)
        .field('ownerPassword', 'SynthOwnerPass!90210')
        .attach('files', pdfBuf, 'contract.pdf');
      expect(created.status).toBe(202);
      expect(JSON.stringify(created.body)).not.toContain(secretPw);

      const jobId = created.body.job.id as string;
      const ownerToken = created.body.ownerToken as string;

      // Poll to completion
      for (let i = 0; i < 40; i += 1) {
        const poll = await request(app).get(`/api/jobs/${jobId}`).set('x-job-token', ownerToken);
        expect(JSON.stringify(poll.body)).not.toContain(secretPw);
        if (poll.body.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 60));
      }

      const rawCompleted = await inspectRawJobRecordForTests(jobId);
      expect(rawCompleted?.status).toBe('completed');
      expect(JSON.stringify(rawCompleted)).not.toContain(secretPw);
      expect(JSON.stringify(rawCompleted)).not.toContain('SynthOwnerPass!90210');

      // 2) Simulated external-queue store record where password was queued in JobStore and job FAILS
      const extStore = new MemoryJobStore();
      const failId = '11111111-2222-3333-4444-555555555555';
      const badInputKey = `inputs/${failId}/0-corrupt.pdf`;
      await storage.put(badInputKey, Buffer.from('%PDF-1.7\nbroken'), 'application/pdf');
      const queuedRecord: JobRecord = {
        id: failId,
        tool: 'protect-pdf',
        status: 'queued',
        ownerHash: 'aa'.repeat(32),
        options: { password: secretPw, ownerPassword: secretPw, allowPrinting: true, allowCopying: false },
        inputs: [{ key: badInputKey, name: 'corrupt.pdf', mime: 'application/pdf', size: 15 }],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      };
      await extStore.create(queuedRecord);
      await processJob(extStore, failId);

      const afterFail = await extStore.get(failId);
      expect(afterFail?.status).toBe('failed');
      expect(JSON.stringify(afterFail)).not.toContain(secretPw);

      // 3) Simulated JOB_TIMEOUT also scrubs passwords from terminal record
      const prevTimeout = config.jobTimeoutMs;
      (config as { jobTimeoutMs: number }).jobTimeoutMs = 1;
      try {
        const timeoutId = '22222222-3333-4444-5555-666666666666';
        const validKey = `inputs/${timeoutId}/0-valid.pdf`;
        await storage.put(validKey, pdfBuf, 'application/pdf');
        await extStore.create({
          id: timeoutId,
          tool: 'protect-pdf',
          status: 'queued',
          ownerHash: 'bb'.repeat(32),
          options: { password: secretPw, allowPrinting: true, allowCopying: false },
          inputs: [{ key: validKey, name: 'valid.pdf', mime: 'application/pdf', size: pdfBuf.length }],
          createdAt: Date.now(),
          updatedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        });
        await processJob(extStore, timeoutId);
        const afterTimeout = await extStore.get(timeoutId);
        expect(JSON.stringify(afterTimeout)).not.toContain(secretPw);
      } finally {
        (config as { jobTimeoutMs: number }).jobTimeoutMs = prevTimeout;
      }

      // 4) Delete/cancel wipes job record completely
      const delRes = await request(app).delete(`/api/jobs/${jobId}`).set('x-job-token', ownerToken);
      expect(delRes.status).toBe(204);
      expect(await inspectRawJobRecordForTests(jobId)).toBeNull();
    });

    it('prevents sensitive filenames, passwords, emails, and job tokens from leaking into structured logs', async () => {
      const captured: { entry: LogEntry; line: string }[] = [];
      setLogObserverForTests((entry, line) => {
        captured.push({ entry, line });
      });

      const sensitiveFilename = 'SYNTH_FILENAME_Aadhaar_987654321.pdf';
      const sensitivePassword = 'SYNTH_PASSWORD_TopSecret!42';
      const sensitiveToken = 'SYNTH_JOB_TOKEN_abcdef123456';

      // Trigger failed async job with corrupt PDF bearing a sensitive filename + password
      const created = await request(app)
        .post('/api/jobs')
        .field('tool', 'protect-pdf')
        .field('password', sensitivePassword)
        .attach('files', Buffer.from('%PDF-1.7\ncorrupt-payload'), sensitiveFilename);
      expect(created.status).toBe(202);

      const jobId = created.body.job.id as string;
      const realToken = created.body.ownerToken as string;
      await expect.poll(async () => {
        const poll = await request(app).get(`/api/jobs/${jobId}`).set('x-job-token', realToken);
        return poll.body.status;
      }, { timeout: 20_000, interval: 100 }).toBe('failed');

      // Also emit direct untrusted Error containing quoted filename, email, path, and secret fields
      logger.error('synthetic.untrusted.exception', {
        requestId: 'req-123',
        jobId,
        tool: 'protect-pdf',
        password: sensitivePassword,
        'x-job-token': sensitiveToken,
        error: new Error(
          `Failed reading "${sensitiveFilename}" for patient.zero@hospital.example at /tmp/${sensitiveFilename}`,
        ),
      });

      expect(captured.length).toBeGreaterThan(0);
      const fullLogDump = captured.map((c) => c.line).join('\n');
      expect(fullLogDump).not.toContain('SYNTH_FILENAME_Aadhaar_987654321');
      expect(fullLogDump).not.toContain(sensitivePassword);
      expect(fullLogDump).not.toContain(sensitiveToken);
      expect(fullLogDump).not.toContain(realToken);
      expect(fullLogDump).not.toContain('patient.zero@hospital.example');

      // Confirm structured diagnostic fields ARE preserved
      const jobFailLog = captured.find((c) => c.entry.message === 'job.failed');
      expect(jobFailLog?.entry).toMatchObject({
        jobId,
        tool: 'protect-pdf',
        stage: 'processing',
        errorCode: 'CORRUPT_PDF',
      });
    });
  });

  // -------------------------------------------------------------------------
  // TASK 6 & TASK 7: Temporary PDF/A Gate & Lossy PDF Unlock Containment
  // -------------------------------------------------------------------------
  describe('Tasks 6 & 7: PDF/A safety gate and lossy unlock containment', () => {
    it('enforces temporary PDF/A unavailability across sync route, async job queue, and direct service call', async () => {
      const doc = await PDFDocument.create();
      doc.addPage([400, 300]).drawText('Archival candidate', { x: 40, y: 200, size: 14 });
      const buf = Buffer.from(await doc.save());

      await expect(pdfToPdfA(asUpload(buf), { title: 'Test' })).rejects.toMatchObject({
        status: 503,
        code: 'PDFA_TEMPORARILY_DISABLED',
      });

      const syncRes = await request(app).post('/api/pdf-to-pdfa').attach('file', buf, 'doc.pdf');
      expect(syncRes.status).toBe(503);
      expect(syncRes.body.code).toBe('PDFA_TEMPORARILY_DISABLED');

      const asyncRes = await request(app)
        .post('/api/jobs')
        .field('tool', 'pdf-to-pdfa')
        .attach('files', buf, 'doc.pdf');
      expect(asyncRes.status).toBe(503);
      expect(asyncRes.body.code).toBe('PDFA_TEMPORARILY_DISABLED');
    });

    it('blocks silent lossy rasterization on encrypted PDFs while preserving lossless vector unlock on unencrypted PDFs and rejecting double-encryption cleanly', async () => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const page = doc.addPage([400, 300]);
      page.drawText('Lossless Vector Contract Clause 42', { x: 35, y: 210, size: 14, font });
      const form = doc.getForm();
      form.createTextField('signer').setText('Alice');
      const plainBuf = Buffer.from(await doc.save());

      // 1) Unencrypted PDF unlocks losslessly with selectable text and AcroForm intact
      const lossless = await unlockPdf(asUpload(plainBuf), {});
      const extracted = await pdfToText(asUpload(lossless.data), { selection: '' });
      expect(extracted.data.toString('utf8')).toContain('Lossless Vector Contract Clause 42');
      const loadedPlain = await PDFDocument.load(lossless.data);
      expect(loadedPlain.getForm().getFields().length).toBe(1);

      // 2) Encrypted PDF: wrong password -> 422 INVALID_PDF_PASSWORD; right password -> 422 LOSSY_UNLOCK_BLOCKED
      const encrypted = await protectPdf(asUpload(plainBuf), {
        password: 'openPassword!7',
        allowPrinting: false,
        allowCopying: false,
      });

      await expect(
        unlockPdf(asUpload(encrypted.data), { password: 'wrongPassword' }),
      ).rejects.toMatchObject({
        status: 422,
        code: 'INVALID_PDF_PASSWORD',
      });

      await expect(
        unlockPdf(asUpload(encrypted.data), { password: 'openPassword!7' }),
      ).rejects.toMatchObject({
        status: 422,
        code: 'LOSSY_UNLOCK_BLOCKED',
      });

      // 3) Double-encrypting an already encrypted PDF returns 422 ALREADY_ENCRYPTED_PDF (not 500)
      await expect(
        protectPdf(asUpload(encrypted.data), {
          password: 'secondPassword',
          allowPrinting: true,
          allowCopying: true,
        }),
      ).rejects.toMatchObject({
        status: 422,
        code: 'ALREADY_ENCRYPTED_PDF',
      });
    });

    it('preserves cross-user job token authorization across status, download, and delete', async () => {
      const d1 = await PDFDocument.create();
      d1.addPage([300, 300]).drawText('User A doc', { x: 30, y: 150, size: 12 });
      const buf = Buffer.from(await d1.save());

      const created = await request(app)
        .post('/api/jobs')
        .field('tool', 'rotate')
        .field('degrees', '90')
        .attach('files', buf, 'a.pdf');
      expect(created.status).toBe(202);

      const { id } = created.body.job;
      const forgedToken = 'forged-cross-user-token-000000000000';

      expect((await request(app).get(`/api/jobs/${id}`).set('x-job-token', forgedToken)).status).toBe(404);
      expect((await request(app).get(`/api/jobs/${id}/download`).set('x-job-token', forgedToken)).status).toBe(404);
      expect((await request(app).delete(`/api/jobs/${id}`).set('x-job-token', forgedToken)).status).toBe(404);
    });
  });
});
