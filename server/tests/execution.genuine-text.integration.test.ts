import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { executionSupervisor } from '../src/execution/index.js';
import { inspectGenuineTextReplacements } from '../src/services/pdfTextContentStream.js';
import { getPdfjs, pdfjsDocParams } from '../src/services/editor.service.js';

async function makePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 120]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('$500', { x: 50, y: 70, size: 24, font, color: rgb(0, 0, 0) });
  page.drawText('TOTAL', { x: 50, y: 30, size: 12, font, color: rgb(0, 0, 0) });
  return Buffer.from(await doc.save());
}

async function extractText(bytes: Buffer): Promise<string> {
  const pdfjs = await getPdfjs();
  const doc = await pdfjs.getDocument(pdfjsDocParams(bytes)).promise;
  const page = await doc.getPage(1);
  const text = await page.getTextContent();
  await doc.destroy();
  return text.items.map((item: any) => ('str' in item ? String(item.str) : '')).join(' ');
}

describe('D010B.1 worker integration smoke', () => {
  it('dispatches edit-inspect-text through isolated worker', { timeout: 30000 }, async () => {
    const pdf = await makePdf();
    const res = await executionSupervisor.execute({
      subjectKey: 'test:smoke',
      operation: 'edit-inspect-text',
      files: [{ originalname: 'doc.pdf', mimetype: 'application/pdf', buffer: pdf }],
      options: { maxRefs: 10 },
      timeoutMs: 20_000,
    });
    expect(res.kind).toBe('json');
    const data = (res as any).data;
    expect(data.contractVersion).toBe(1);
    expect(typeof data.documentFingerprint).toBe('string');
    expect(Array.isArray(data.refs)).toBe(true);
    expect(data.refs.length).toBeGreaterThan(0);
    expect(data.refs[0].originalText).toBeDefined();
  });

  it('dispatches edit-apply genuine replacement through isolated worker', { timeout: 30000 }, async () => {
    const pdf = await makePdf();
    const inspection = await inspectGenuineTextReplacements(pdf);
    const target = inspection.refs.find((r) => r.originalText === '$500');
    expect(target).toBeTruthy();
    const res = await executionSupervisor.execute({
      subjectKey: 'test:smoke',
      operation: 'edit-apply',
      files: [{ originalname: 'doc.pdf', mimetype: 'application/pdf', buffer: pdf }],
      options: {
        operations: {
          pages: [{ id: 'p1', source: 0 }],
          annotations: [],
          genuineTextReplacements: [{ sourceRef: target, replacementText: '$750' }],
        },
      },
      timeoutMs: 30_000,
    });
    expect(res.kind).toBe('file');
    const out = (res as any).output.data as Buffer;
    const text = await extractText(Buffer.from(out));
    expect(text).toContain('$750');
    expect(text).toContain('TOTAL');
    expect(text).not.toContain('$500');
  });
});
