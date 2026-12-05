import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { applyGenuineTextReplacements, inspectGenuineTextReplacements } from '../src/services/pdfTextContentStream.js';
import { getPdfjs, createPdfCanvasFactory } from '../src/services/editor.service.js';
import { createCanvas } from '@napi-rs/canvas';
import path from 'node:path';

const STANDARD_FONTS_DIR = `${path.join(process.cwd(), 'node_modules', 'pdfjs-dist', 'standard_fonts').replace(/\\/g, '/')}/`;

// Render options selected after investigation: disableFontFace:false/useSystemFonts:false produced
// nonWhite glyph pixels but zero text-delta (506->0) in this runtime; useSystemFonts:true yields
// actual glyph bitmaps and measurable deltas. This uses PDF.js + @napi-rs/canvas with standard fonts.
const RENDER_OPTS = { useSystemFonts: true, disableFontFace: false, verbosity: 0 };

async function makePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 120]);
  page.drawText('$500', { x: 50, y: 70, size: 24, font, color: rgb(0,0,0) });
  page.drawText('$500', { x: 200, y: 70, size: 24, font, color: rgb(0,0,0) });
  page.drawText('TOTAL', { x: 50, y: 30, size: 12, font, color: rgb(0,0,0) });
  page.drawRectangle({ x: 40, y: 20, width: 100, height: 2, color: rgb(0,0,0) });
  return Buffer.from(await doc.save());
}

async function extractText(bytes: Buffer): Promise<string> {
  const pdfjs = await getPdfjs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), standardFontDataUrl: STANDARD_FONTS_DIR, ...RENDER_OPTS }).promise;
  const page = await doc.getPage(1);
  const tc = await page.getTextContent();
  await doc.destroy();
  return tc.items.map((it:any)=>('str' in it?String(it.str):'')).join(' ');
}

async function renderRaw(bytes: Buffer): Promise<{ data: Uint8ClampedArray; width: number; height: number; png: Buffer; nonWhite: number }> {
  const pdfjs = await getPdfjs();
  const factory = createPdfCanvasFactory();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), standardFontDataUrl: STANDARD_FONTS_DIR, canvasFactory: factory, ...RENDER_OPTS } as any).promise;
  const page = await doc.getPage(1);
  const vp = page.getViewport({ scale: 1.5 });
  const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx as any, viewport: vp, canvasFactory: factory } as any).promise;
  await doc.destroy();
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let nonWhite = 0;
  for (let i=0;i<img.data.length;i+=4){ if (img.data[i]!==255 || img.data[i+1]!==255 || img.data[i+2]!==255) nonWhite++; }
  return { data: new Uint8ClampedArray(img.data), width: canvas.width, height: canvas.height, png: Buffer.from(canvas.toBuffer('image/png')), nonWhite };
}

function countResource(raw: string, needle: RegExp): number { return (raw.match(needle) || []).length; }
function diff(a:{data:Uint8ClampedArray;width:number;height:number}, b:{data:Uint8ClampedArray;width:number;height:number}, region:{xMin:number;xMax:number;yMin:number;yMax:number}) {
  let changedTotal = 0, changedInside = 0, changedOutside = 0;
  for (let y=0; y<a.height; y++) {
    for (let x=0; x<a.width; x++) {
      const i = (y*a.width + x) * 4;
      const d = Math.abs(a.data[i]-b.data[i])+Math.abs(a.data[i+1]-b.data[i+1])+Math.abs(a.data[i+2]-b.data[i+2])+Math.abs(a.data[i+3]-b.data[i+3]);
      if (d > 20) { changedTotal++; const inside = x>=region.xMin && x<=region.xMax && y>=region.yMin && y<=region.yMax; if (inside) changedInside++; else changedOutside++; }
    }
  }
  return { changedTotal, changedInside, changedOutside };
}

describe('D010B.8A independent fidelity (actual glyph pixel diff)', () => {
  it('shows actual glyph delta inside expected region only; text/vector/geometry intact', async () => {
    const original = await makePdf();
    const insp = await inspectGenuineTextReplacements(original);
    const left = insp.refs.filter(r=>r.originalText==='$500').sort((a,b)=>a.operatorIndex-b.operatorIndex)[0];
    const out = await applyGenuineTextReplacements(original, [{ sourceRef: left, replacementText:'$750' }]);

    const text = await extractText(Buffer.from(out.bytes));
    expect(text).toContain('$750');
    expect(text).toContain('$500'); // untouched second
    expect(text).toContain('TOTAL');

    const rawOrig = Buffer.from(original).toString('latin1');
    const rawOut = Buffer.from(out.bytes).toString('latin1');
    expect(rawOut).not.toContain('/Subtype /Image');
    expect(countResource(rawOut, /\/Subtype\s*\/Image/g)).toBe(0);
    expect(countResource(rawOut, /\/BaseFont\b/g)).toBeGreaterThan(0);
    expect(countResource(rawOut, /\/BaseFont\b/g)).toBeLessThanOrEqual(countResource(rawOrig, /\/BaseFont\b/g) + 2);

    const a = await renderRaw(original);
    const b = await renderRaw(Buffer.from(out.bytes));
    expect(a.width).toBe(b.width); expect(a.height).toBe(b.height);

    // Expected modification region (PDF coords: left $500 at x=50,y=70,size=24 in 300x120 page; scale 1.5).
    const scale = 1.5;
    const expected = { xMin: Math.floor(40*scale), xMax: Math.ceil(160*scale), yMin: Math.floor((120-100)*scale), yMax: Math.ceil((120-60)*scale) };
    const d = diff(a,b,expected);
    console.log(JSON.stringify({ ...d, expected, width:a.width, height:a.height, nonWhiteA:a.nonWhite, nonWhiteB:b.nonWhite, renderEngine:'pdfjs+@napi-rs/canvas+standard_fonts+systemFonts' }));

    expect(a.nonWhite).toBeGreaterThan(50);
    expect(b.nonWhite).toBeGreaterThan(50);
    expect(d.changedTotal).toBeGreaterThan(10);
    expect(d.changedInside).toBeGreaterThan(10);
    expect(d.changedOutside).toBe(0);

    const doc = await PDFDocument.load(out.bytes);
    const p = doc.getPage(0);
    expect(p.getWidth()).toBe(300);
    expect(p.getHeight()).toBe(120);
  });

  it('rejects stale/forged refs safely', async () => {
    const original = await makePdf();
    const insp = await inspectGenuineTextReplacements(original);
    const target = insp.refs.find(r=>r.originalText==='$500')!;
    const forged = { ...target, originalEncodedHex: 'ff'.repeat(target.originalEncodedHex.length/2) };
    await expect(applyGenuineTextReplacements(original, [{ sourceRef: forged as any, replacementText:'$750' }])).rejects.toBeTruthy();
  });
});
