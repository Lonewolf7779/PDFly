import sharp from 'sharp';
import { PDFArray, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { applyEdits, renderPages, type Annotation } from '../src/services/editor.service';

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

  it('blocks silent flattening of interactive AcroForm fields while preserving fillable fields on unrelated edits', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([400, 300]);
    const form = document.getForm();
    const field = form.createTextField('name');
    field.setText('OLD VALUE');
    field.addToPage(page, { x: 40, y: 240, width: 200, height: 24 });
    form.updateFieldAppearances(await document.embedFont(StandardFonts.Helvetica));
    const source = Buffer.from(await document.save());

    // Direct field overlay on an interactive AcroForm PDF must be rejected rather than silently flattening the form
    const fieldAttempt: Annotation[] = [
      { type: 'field', pageId: 'p0', x: 0.1, y: 0.2, width: 0.5, height: 0.08, value: 'NEW VALUE', color: '#000000', fontSize: 12 },
    ];
    await expect(
      applyEdits(uploaded(source), { pages: [{ id: 'p0', source: 0 }], annotations: fieldAttempt }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'INTERACTIVE_FORM_EDITING_RESTRICTED',
    });

    // Unrelated overlay edit must preserve the interactive AcroForm field and its existing value intact
    const unrelated: Annotation[] = [
      { type: 'text', pageId: 'p0', x: 0.1, y: 0.65, text: 'REVIEWED NOTE', color: '#000000', fontSize: 12, font: 'helvetica' },
    ];
    const result = await applyEdits(uploaded(source), { pages: [{ id: 'p0', source: 0 }], annotations: unrelated });
    const outDoc = await PDFDocument.load(result.data);
    expect(outDoc.getForm().getTextField('name').getText()).toBe('OLD VALUE');
    const items = await textItems(result.data);
    expect(items.some((item) => item.str.includes('REVIEWED NOTE'))).toBe(true);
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

  it('renders Unicode/non-WinAnsi text, whiteout boxes, embedded signature images, and page rotation cleanly', async () => {
    const document = await PDFDocument.create();
    document.addPage([400, 300]);
    const source = Buffer.from(await document.save());
    const pngBuffer = await sharp({
      create: { width: 80, height: 30, channels: 4, background: { r: 20, g: 40, b: 180, alpha: 0.9 } },
    })
      .png()
      .toBuffer();
    const dataUrl = `data:image/png;base64,${pngBuffer.toString('base64')}`;

    const annotations: Annotation[] = [
      { type: 'whiteout', pageId: 'p0', x: 0.1, y: 0.1, width: 0.3, height: 0.1 },
      { type: 'text', pageId: 'p0', x: 0.15, y: 0.35, text: 'Amount: ₹5,000 ✓ नमस्ते', color: '#1d4ed8', fontSize: 16, font: 'helvetica' },
      { type: 'image', pageId: 'p0', x: 0.5, y: 0.6, width: 0.25, height: 0.12, dataUrl },
    ];

    const result = await applyEdits(uploaded(source), {
      pages: [{ id: 'p0', source: 0, rotation: 90 }],
      annotations,
    });
    const outDoc = await PDFDocument.load(result.data);
    expect(outDoc.getPageCount()).toBe(1);
    expect(outDoc.getPage(0).getRotation().angle).toBe(90);
  });

  it('extracts existing text blocks for Sejda-style in-place editing and writes clickable links, stamps, ellipses, and symbols', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([400, 300]);
    const font = await document.embedFont(StandardFonts.Helvetica);
    page.drawText('Invoice 2025', { x: 40, y: 240, size: 16, font });
    const source = Buffer.from(await document.save());

    const rendered = await renderPages(uploaded(source), { dpi: 96 });
    expect(rendered[0].textBlocks.length).toBeGreaterThan(0);
    const block = rendered[0].textBlocks.find((b) => b.text.includes('Invoice'));
    expect(block).toBeDefined();

    const annotations: Annotation[] = [
      {
        type: 'text',
        pageId: 'p0',
        x: block!.x,
        y: block!.y,
        text: 'Invoice 2026',
        color: '#111827',
        fontSize: block!.fontSize,
        font: block!.font,
        bold: true,
        mask: { x: block!.boxX, y: block!.boxY, width: block!.boxWidth, height: block!.boxHeight },
      },
      { type: 'link', pageId: 'p0', x: 0.1, y: 0.15, width: 0.3, height: 0.08, url: 'https://example.com' },
      { type: 'ellipse', pageId: 'p0', x: 0.5, y: 0.4, width: 0.2, height: 0.15, color: '#dc2626', widthPt: 2, fillColor: '#fef08a' },
      { type: 'stamp', pageId: 'p0', x: 0.6, y: 0.1, width: 0.28, height: 0.07, label: 'PAID', color: '#059669' },
      { type: 'symbol', pageId: 'p0', x: 0.2, y: 0.6, symbol: 'check', sizePt: 16, color: '#059669' },
      { type: 'underline', pageId: 'p0', x: 0.1, y: 0.7, width: 0.3, height: 0.03, color: '#2563eb' },
      { type: 'note', pageId: 'p0', x: 0.5, y: 0.7, width: 0.3, height: 0.12, text: 'Reviewed OK', color: '#eab308' },
    ];

    const result = await applyEdits(uploaded(source), { pages: [{ id: 'p0', source: 0 }], annotations });
    const outDoc = await PDFDocument.load(result.data);
    const annots = outDoc.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
    expect(annots?.size()).toBeGreaterThanOrEqual(1);

    const items = await textItems(result.data);
    expect(items.some((item) => item.str.includes('2026'))).toBe(true);
  });
});
