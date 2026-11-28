import { PDFDocument, StandardFonts } from 'pdf-lib';
import { applyEdits, type Annotation } from '../src/services/editor.service';

type Upload = { originalname: string; buffer: Buffer; mimetype: string };

async function textItems(data: Buffer): Promise<{ str: string; x: number; y: number }[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const document = await pdfjs.getDocument({ data: new Uint8Array(data), useSystemFonts: true }).promise;
  const page = await document.getPage(1);
  const content = await page.getTextContent();
  return content.items.flatMap((item) => {
    if (!('str' in item) || typeof item.str !== 'string' || !('transform' in item)) return [];
    return [{ str: item.str, x: Number(item.transform[4]), y: Number(item.transform[5]) }];
  });
}

function uploaded(data: Buffer): Upload {
  return { originalname: 'doc.pdf', buffer: data, mimetype: 'application/pdf' };
}

describe('editor correctness', () => {
  it('places text at the clicked coordinates', async () => {
    const document = await PDFDocument.create();
    document.addPage([400, 300]);
    const source = Buffer.from(await document.save());
    const annotations: Annotation[] = [
      { type: 'text', pageId: 'p0', x: 0.1, y: 0.2, text: 'EDITED', color: '#000000', fontSize: 14, font: 'helvetica' },
    ];
    const result = await applyEdits(uploaded(source), { pages: [{ id: 'p0', source: 0 }], annotations });
    const items = await textItems(result.data);
    const edited = items.find((item) => item.str === 'EDITED');
    expect(edited).toBeDefined();
    expect(edited?.x).toBeCloseTo(40, 0);
    expect(edited?.y).toBeCloseTo(240, 0);
  });

  it('maps annotations into a cropped page', async () => {
    const document = await PDFDocument.create();
    document.addPage([400, 300]);
    const source = Buffer.from(await document.save());
    const annotations: Annotation[] = [
      { type: 'text', pageId: 'p0', x: 0.1, y: 0.1, text: 'CROPPED', color: '#000000', fontSize: 14, font: 'helvetica' },
    ];
    const operations = {
      pages: [{ id: 'p0', source: 0, crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 } }],
      annotations,
    };
    const result = await applyEdits(uploaded(source), operations);
    const items = await textItems(result.data);
    const edited = items.find((item) => item.str === 'CROPPED');
    expect(edited?.x).toBeCloseTo(120, 0);
    expect(edited?.y).toBeCloseTo(210, 0);
  });

  it('replaces form field values without leaving the original value', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([400, 300]);
    const form = document.getForm();
    const field = form.createTextField('name');
    field.setText('OLD VALUE');
    field.addToPage(page, { x: 40, y: 240, width: 200, height: 24 });
    form.updateFieldAppearances(await document.embedFont(StandardFonts.Helvetica));
    const source = Buffer.from(await document.save());
    const annotations: Annotation[] = [
      { type: 'field', pageId: 'p0', x: 0.1, y: 0.2, width: 0.5, height: 0.08, value: 'NEW VALUE', color: '#000000', fontSize: 12 },
    ];
    const result = await applyEdits(uploaded(source), { pages: [{ id: 'p0', source: 0 }], annotations });
    const items = await textItems(result.data);
    expect(items.some((item) => item.str.includes('OLD'))).toBe(false);
    expect(items.some((item) => item.str.includes('NEW'))).toBe(true);
  });

  it('clamps field boxes placed near the right edge', async () => {
    const document = await PDFDocument.create();
    document.addPage([400, 300]);
    const source = Buffer.from(await document.save());
    const annotations: Annotation[] = [
      { type: 'field', pageId: 'p0', x: 0.98, y: 0.2, width: 0.02, height: 0.075, value: 'X', color: '#000000', fontSize: 12 },
    ];
    await expect(applyEdits(uploaded(source), { pages: [{ id: 'p0', source: 0 }], annotations })).resolves.toBeDefined();
  });
});
