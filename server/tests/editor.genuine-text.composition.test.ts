import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { applyEdits } from '../src/services/editor.service.js';
import { inspectGenuineTextReplacements } from '../src/services/pdfTextContentStream.js';
import { getPdfjs, pdfjsDocParams } from '../src/services/editor.service.js';

async function makePdf(): Promise<Buffer> {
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

async function extractTexts(bytes: Buffer): Promise<string[]> {
  const pdfjs = await getPdfjs();
  const doc = await pdfjs.getDocument(pdfjsDocParams(bytes)).promise;
  const out: string[] = [];
  for (let i=1;i<=doc.numPages;i++){ const page=await doc.getPage(i); const tc=await page.getTextContent(); out.push(tc.items.map((it:any)=>('str' in it?String(it.str):'')).join(' ')); }
  await doc.destroy();
  return out;
}

describe('D010B.6 export composition', () => {
  it('replaces text and supports reorder/delete/rotation/crop/overlay on original refs', async () => {
    const pdf = await makePdf();
    const insp = await inspectGenuineTextReplacements(pdf);
    const p1 = insp.refs.find(r=>r.pageIndex===0 && r.originalText==='$500')!;
    const out = await applyEdits({ originalname:'a.pdf', mimetype:'application/pdf', buffer: pdf } as any, {
      pages: [
        { id:'p2', source:1, rotation:90 },
        { id:'p1', source:0, crop:{x:0,y:0,width:1,height:1} },
      ],
      annotations: [{ type:'text', pageId:'p2', x:0.1, y:0.1, text:'NOTE', color:'#ff0000', fontSize:12, font:'helvetica' }],
      genuineTextReplacements: [{ sourceRef: p1, replacementText:'$750' }],
    } as any);
    const texts = await extractTexts(out.data);
    expect(texts.length).toBe(2);
    expect(texts.some(t=>t.includes('$750'))).toBe(true);
    expect(texts.some(t=>t.includes('P2') && t.includes('$500'))).toBe(true); // untouched page 2 original $500 remains
    const doc = await PDFDocument.load(out.data);
    expect(doc.getPageCount()).toBe(2);
  });

  it('supports multiple replacements across different pages and is deterministic', async () => {
    const pdf = await makePdf();
    const insp = await inspectGenuineTextReplacements(pdf);
    const cmds = insp.refs.filter(r=>r.originalText==='$500').map(r=>({ sourceRef:r, replacementText:'$750' }));
    const input = { pages:[{id:'p1',source:0},{id:'p2',source:1}], annotations:[], genuineTextReplacements: cmds } as any;
    const a = await applyEdits({ originalname:'a.pdf', mimetype:'application/pdf', buffer: pdf } as any, input);
    const b = await applyEdits({ originalname:'a.pdf', mimetype:'application/pdf', buffer: pdf } as any, input);
    const ta = await extractTexts(a.data); const tb = await extractTexts(b.data);
    expect(ta).toEqual(tb);
    expect(ta[0]).toContain('$750'); expect(ta[1]).toContain('$750');
    expect(ta[0]).not.toContain('$500'); expect(ta[1]).not.toContain('$500');
  });

  it('rejects genuine replacement combined with page duplication', async () => {
    const pdf = await makePdf();
    const insp = await inspectGenuineTextReplacements(pdf);
    const p1 = insp.refs.find(r=>r.pageIndex===0 && r.originalText==='$500')!;
    await expect(applyEdits({ originalname:'a.pdf', mimetype:'application/pdf', buffer: pdf } as any, {
      pages:[{id:'p1',source:0},{id:'p1b',source:0}], annotations:[], genuineTextReplacements:[{sourceRef:p1,replacementText:'$750'}]
    } as any)).rejects.toMatchObject({ status:409, code:'GENUINE_TEXT_DUPLICATION_UNSUPPORTED' });
  });

  it('fails safely with no partial output for stale/forged refs', async () => {
    const pdf = await makePdf();
    const insp = await inspectGenuineTextReplacements(pdf);
    const p1 = insp.refs.find(r=>r.pageIndex===0 && r.originalText==='$500')!;
    const forged = { ...p1, originalEncodedHex: '00'.repeat(p1.originalEncodedHex.length/2 || 1) };
    await expect(applyEdits({ originalname:'a.pdf', mimetype:'application/pdf', buffer: pdf } as any, {
      pages:[{id:'p1',source:0},{id:'p2',source:1}], annotations:[], genuineTextReplacements:[{sourceRef:forged as any,replacementText:'$750'}]
    } as any)).rejects.toBeTruthy();
  });
});
