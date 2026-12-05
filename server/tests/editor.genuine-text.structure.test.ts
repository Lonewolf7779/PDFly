import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts, rgb } from 'pdf-lib';
import { applyGenuineTextReplacements, inspectGenuineTextReplacements } from '../src/services/pdfTextContentStream.js';
import { applyEdits } from '../src/services/editor.service.js';

async function makeStructuredPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle('Invoice Title');
  doc.setAuthor('Alice');
  doc.setSubject('Structure Preservation');
  doc.setKeywords(['invoice', 'd010b']);
  doc.setCreator('pdfly-test');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 200]);
  page.drawText('$500', { x: 50, y: 150, size: 24, font, color: rgb(0,0,0) });
  page.drawText('TOTAL', { x: 50, y: 120, size: 12, font, color: rgb(0,0,0) });

  const link = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Link', Rect: [50, 145, 120, 175], Border: [0, 0, 0],
    A: { Type: 'Action', S: 'URI', URI: PDFString.of('https://example.com/invoice') },
  }));
  page.node.addAnnot(link);
  const note = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Text', Rect: [200, 150, 220, 170], Contents: PDFHexString.fromText('existing note'), Name: 'Comment',
  }));
  page.node.addAnnot(note);

  const outlineRef = doc.context.nextRef();
  const itemRef = doc.context.nextRef();
  const item = doc.context.obj({ Title: PDFHexString.fromText('Page 1'), Parent: outlineRef, Dest: [page.ref, 'Fit'] });
  const outline = doc.context.obj({ Type: 'Outlines', Count: 1, First: itemRef, Last: itemRef });
  doc.context.assign(outlineRef, outline);
  doc.context.assign(itemRef, item);
  doc.catalog.set(PDFName.of('Outlines'), outlineRef);

  await doc.attach(new Uint8Array([1,2,3,4,5]), 'evidence.txt', { mimeType: 'text/plain', description: 'evidence' });
  const form = doc.getForm();
  const tf = form.createTextField('invoice.note');
  tf.addToPage(page, { x: 50, y: 40, width: 120, height: 20, borderWidth: 1 });
  tf.setText('hello');
  return Buffer.from(await doc.save());
}

describe('D010B.8 structure preservation', () => {
  it('preserves metadata, link/note annotations, outlines, attachment, AcroForm after genuine replacement', async () => {
    const original = await makeStructuredPdf();
    const insp = await inspectGenuineTextReplacements(original);
    const target = insp.refs.find(r=>r.originalText==='$500')!;
    const outBytes = Buffer.from((await applyGenuineTextReplacements(original, [{ sourceRef: target, replacementText:'$750' }])).bytes);
    const out = await PDFDocument.load(outBytes);

    expect(out.getTitle()).toBe('Invoice Title');
    expect(out.getAuthor()).toBe('Alice');
    expect(out.getSubject()).toBe('Structure Preservation');
    expect(out.getKeywords()).toContain('invoice');
    expect(out.getCreator()).toBe('pdfly-test');
    // Producer is overwritten by pdf-lib on save; this is a known library behavior, not document-structure corruption.

    const page = out.getPage(0);
    const annots = page.node.Annots();
    expect(annots).toBeTruthy();
    const arr = annots as PDFArray;
    const annotsObjs = arr.asArray().map(r => out.context.lookup(r)).filter(Boolean) as PDFDict[];
    const subtypes = annotsObjs.map(a => { const s = a.get(PDFName.of('Subtype')); return s instanceof PDFName ? s.decodeText() : String(s); });
    expect(subtypes).toContain('Link');
    expect(subtypes).toContain('Text');
    expect(subtypes).toContain('Widget');

    const linkAnnot = annotsObjs.find(a => (a.get(PDFName.of('Subtype')) as any)?.decodeText?.() === 'Link')!;
    const action = out.context.lookup(linkAnnot.get(PDFName.of('A'))) as PDFDict;
    const uri = action.get(PDFName.of('URI')) as PDFString;
    expect(uri.decodeText()).toBe('https://example.com/invoice');

    const outlinesRef = out.catalog.get(PDFName.of('Outlines'));
    expect(outlinesRef).toBeTruthy();
    const outlines = out.context.lookup(outlinesRef) as PDFDict;
    expect((outlines.get(PDFName.of('Type')) as PDFName).decodeText()).toBe('Outlines');

    const names = out.catalog.get(PDFName.of('Names')) as PDFDict | undefined;
    expect(names).toBeTruthy();
    const embedded = out.context.lookup(names!.get(PDFName.of('EmbeddedFiles'))) as PDFDict;
    const namesArr = out.context.lookup(embedded.get(PDFName.of('Names'))) as PDFArray;
    const items = namesArr.asArray();
    expect(items.length).toBeGreaterThanOrEqual(2);
    const firstName = items[0] as PDFHexString | PDFString;
    expect(firstName.decodeText()).toBe('evidence.txt');

    const form = out.getForm();
    const field = form.getTextField('invoice.note');
    expect(field.getText()).toBe('hello');
  });

  it('preserves structure through applyEdits composition and rejects unsupported structural combo explicitly', async () => {
    const original = await makeStructuredPdf();
    const insp = await inspectGenuineTextReplacements(original);
    const target = insp.refs.find(r=>r.originalText==='$500')!;

    // Unsupported combo: duplication + genuine replacement. Both possible codes are explicit safe rejections.
    const err: any = await applyEdits({ originalname:'a.pdf', mimetype:'application/pdf', buffer: original } as any, {
      pages:[{id:'p1',source:0},{id:'p1b',source:0}], annotations:[], genuineTextReplacements:[{sourceRef:target,replacementText:'$750'}]
    } as any).catch((e:any)=>e);
    expect(err.status).toBe(409);
    expect(['GENUINE_TEXT_DUPLICATION_UNSUPPORTED','STRUCTURAL_PAGE_OP_UNSUPPORTED']).toContain(err.code);

    const outRes = await applyEdits({ originalname:'a.pdf', mimetype:'application/pdf', buffer: original } as any, {
      pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{sourceRef:target,replacementText:'$750'}]
    } as any);
    const out = await PDFDocument.load(outRes.data);
    expect(out.getTitle()).toBe('Invoice Title');
    expect(out.catalog.get(PDFName.of('Outlines'))).toBeTruthy();
    expect(out.getForm().getTextField('invoice.note').getText()).toBe('hello');
  });
});
