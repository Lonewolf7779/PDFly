import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { applyGenuineTextReplacements, inspectGenuineTextReplacements } from '../src/services/pdfTextContentStream.js';

async function makeTwoPagePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([300, 120]);
  p1.drawText('$500', { x: 50, y: 70, size: 24, font, color: rgb(0,0,0) });
  p1.drawText('P1', { x: 50, y: 30, size: 12, font, color: rgb(0,0,0) });
  const p2 = doc.addPage([300, 120]);
  p2.drawText('$500', { x: 50, y: 70, size: 24, font, color: rgb(0,0,0) });
  p2.drawText('P2', { x: 50, y: 30, size: 12, font, color: rgb(0,0,0) });
  return Buffer.from(await doc.save());
}

describe('D010B.3 bounded inspection', () => {
  it('inspects only requested page and keeps refs deterministic', async () => {
    const pdf = await makeTwoPagePdf();
    const a = await inspectGenuineTextReplacements(pdf, { pageIndexes: [1], maxRefs: 10 } as any);
    const b = await inspectGenuineTextReplacements(pdf, { pageIndexes: [1], maxRefs: 10 } as any);
    expect(a.inspectedPageIndexes).toEqual([1]);
    expect(a.refs.length).toBeGreaterThan(0);
    expect(a.refs.every((r) => r.pageIndex === 1)).toBe(true);
    expect(a.truncated).toBe(false);
    expect(a.totalOccurrences).toBe(a.refs.length);
    expect(a.refs).toEqual(b.refs);
    expect(a.documentFingerprint).toBe(b.documentFingerprint);
  });

  it('enforces maxRefs during inspection and reports truncation explicitly', async () => {
    const pdf = await makeTwoPagePdf();
    const full = await inspectGenuineTextReplacements(pdf, { pageIndexes: [0, 1], maxRefs: 10 } as any);
    const limited = await inspectGenuineTextReplacements(pdf, { pageIndexes: [0, 1], maxRefs: 1 } as any);
    expect(full.refs.length).toBeGreaterThan(1);
    expect(limited.refs.length).toBe(1);
    expect(limited.totalOccurrences).toBe(full.totalOccurrences);
    expect(limited.truncated).toBe(true);
    expect(limited.inspectedPageIndexes).toEqual([0, 1]);
    expect(limited.refs[0]).toEqual(full.refs[0]);
  });

  it('rejects invalid page and limit inputs', async () => {
    const pdf = await makeTwoPagePdf();
    await expect(inspectGenuineTextReplacements(pdf, { pageIndexes: [9] } as any)).rejects.toMatchObject({ code: 'SOURCE_REF_INVALID' });
    await expect(inspectGenuineTextReplacements(pdf, { pageIndexes: [] } as any)).rejects.toMatchObject({ code: 'SOURCE_REF_INVALID' });
    await expect(inspectGenuineTextReplacements(pdf, { maxRefs: 0 } as any)).rejects.toMatchObject({ code: 'SOURCE_REF_INVALID' });
  });

  it('keeps inspection read-only and preserves security rejection', async () => {
    const pdf = await makeTwoPagePdf();
    const before = Buffer.from(pdf).toString('base64');
    await inspectGenuineTextReplacements(pdf, { pageIndexes: [0], maxRefs: 1 } as any);
    const after = Buffer.from(pdf).toString('base64');
    expect(after).toBe(before);

    const broken = Buffer.from(pdf);
    const marker = Buffer.from('stream\n', 'latin1');
    const idx = broken.indexOf(marker);
    expect(idx).toBeGreaterThan(-1);
    for (let i = idx + marker.length; i < Math.min(broken.length, idx + marker.length + 20); i += 1) broken[i] = broken[i] ^ 0xff;
    await expect(inspectGenuineTextReplacements(broken, { pageIndexes: [0], maxRefs: 1 } as any)).rejects.toBeInstanceOf(Error);
  });
});
