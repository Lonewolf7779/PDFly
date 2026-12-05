import zlib from 'node:zlib';
import sharp from 'sharp';
import request from 'supertest';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFString,
  StandardFonts,
  degrees,
  rgb,
} from 'pdf-lib';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { documentExecutionService } from '../src/execution';
import {
  applyEdits,
  inspectPdfPreflight,
  renderPages,
  type Annotation,
  type PageSpec,
} from '../src/services/editor.service';
import { encryptPdfDocument } from '../src/services/pdf-encrypt';

const app = createApp();

function binaryParser(res: request.Response, callback: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
  res.on('error', callback);
}

function asUpload(buffer: Buffer, originalname = 'fixture.pdf') {
  return { originalname, buffer, mimetype: 'application/pdf' };
}

let pdfjsCache: any = null;
async function getIndependentPdfjs() {
  if (!pdfjsCache) {
    pdfjsCache = await import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return pdfjsCache;
}

async function extractTextIndependent(pdfBytes: Buffer): Promise<string[]> {
  const pdfjs = await getIndependentPdfjs();
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    disableFontFace: true,
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0,
  }).promise;
  const pages: string[] = [];
  try {
    for (let i = 1; i <= doc.numPages; i += 1) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      pages.push(
        tc.items
          .filter((item: any) => typeof item?.str === 'string')
          .map((item: any) => item.str)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim(),
      );
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  return pages;
}

async function extractAnnotationsIndependent(pdfBytes: Buffer, pageNum = 1): Promise<any[]> {
  const pdfjs = await getIndependentPdfjs();
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    disableFontFace: true,
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0,
  }).promise;
  try {
    const page = await doc.getPage(pageNum);
    const annots = await page.getAnnotations({ intent: 'display' });
    page.cleanup();
    return annots;
  } finally {
    await doc.destroy();
  }
}

function dataUrlToBuffer(dataUrl: string): Buffer {
  return Buffer.from(dataUrl.split(',')[1], 'base64');
}

async function comparePixelRegions(
  pngBefore: Buffer,
  pngAfter: Buffer,
  editBox: { x: number; y: number; width: number; height: number },
) {
  const metaA = await sharp(pngBefore).metadata();
  const metaB = await sharp(pngAfter).metadata();
  expect(metaB.width).toBe(metaA.width);
  expect(metaB.height).toBe(metaA.height);
  const w = metaA.width!;
  const h = metaA.height!;
  const rawA = await sharp(pngBefore).ensureAlpha().raw().toBuffer();
  const rawB = await sharp(pngAfter).ensureAlpha().raw().toBuffer();

  const x0 = Math.floor(editBox.x * w);
  const y0 = Math.floor(editBox.y * h);
  const x1 = Math.ceil((editBox.x + editBox.width) * w);
  const y1 = Math.ceil((editBox.y + editBox.height) * h);

  let diffInside = 0;
  let diffOutside = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      const delta =
        Math.abs(rawA[idx] - rawB[idx]) +
        Math.abs(rawA[idx + 1] - rawB[idx + 1]) +
        Math.abs(rawA[idx + 2] - rawB[idx + 2]);
      if (delta > 6) {
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) diffInside += 1;
        else diffOutside += 1;
      }
    }
  }
  return { diffInside, diffOutside };
}

async function buildSignedPdfFixture(options?: {
  certifiedDocMdp?: 1 | 2 | 3;
  withFieldMdp?: boolean;
}): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  page.drawText('Executed Master Services Agreement', { x: 72, y: 760, size: 15, font });

  const references: PDFDict[] = [];
  if (options?.certifiedDocMdp) {
    references.push(
      doc.context.obj({
        Type: 'SigRef',
        TransformMethod: 'DocMDP',
        TransformParams: { Type: 'TransformParams', P: options.certifiedDocMdp, V: '1.2' },
      }),
    );
  }
  if (options?.withFieldMdp) {
    references.push(
      doc.context.obj({
        Type: 'SigRef',
        TransformMethod: 'FieldMDP',
        TransformParams: { Type: 'TransformParams', Action: 'All', V: '1.2' },
      }),
    );
  }

  const sigDict = doc.context.obj({
    Type: 'Sig',
    Filter: 'Adobe.PPKLite',
    SubFilter: 'adbe.pkcs7.detached',
    ByteRange: [0, 140, 420, 560],
    Contents: PDFHexString.of('3082010A0282010100AABBCCDDEEFF00112233445566778899'),
    Reason: PDFString.of('Authoritative Contract Execution'),
    ...(references.length ? { Reference: references } : {}),
  });
  const sigRef = doc.context.register(sigDict);

  const sigWidget = doc.context.register(
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      T: PDFString.of('PrimarySignature'),
      V: sigRef,
      Rect: [72, 660, 260, 710],
      P: page.ref,
      ...(options?.withFieldMdp
        ? { Lock: { Type: 'SigFieldLock', Action: 'All' } }
        : {}),
    }),
  );
  page.node.set(PDFName.of('Annots'), doc.context.obj([sigWidget]));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [sigWidget], SigFlags: 3 }));
  if (options?.certifiedDocMdp) {
    doc.catalog.set(PDFName.of('Perms'), doc.context.obj({ DocMDP: sigRef }));
  }

  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

describe('Directive 007 — Document Integrity, Signature Protection & Golden Corpus Suite', () => {
  const origRequireAuth = config.requireAuthForJobs;
  const origFreeQuota = config.freeMonthlyJobQuota;

  afterEach(() => {
    (config as { requireAuthForJobs: boolean }).requireAuthForJobs = origRequireAuth;
    (config as { freeMonthlyJobQuota: number }).freeMonthlyJobQuota = origFreeQuota;
  });

  afterAll(async () => {
    await documentExecutionService.close();
  });

  // ---------------------------------------------------------------------------
  // F01: Ordinary selectable text, font preservation, pixel-region diff, honest masking
  // ---------------------------------------------------------------------------
  it('F01: preserves original text, embedded fonts, dimensions, and unaffected pixels on overlay edits, and maintains honest visual-masking semantics', async () => {
    const doc = await PDFDocument.create();
    const courier = await doc.embedFont(StandardFonts.CourierBold);
    const page = doc.addPage([595.28, 841.89]);
    page.drawText('Invoice #1042 - Amount Due: $500.00', { x: 60, y: 740, size: 14, font: courier });
    page.drawText('Unaffected footer clause remains intact.', { x: 60, y: 120, size: 11, font: courier });
    const src = Buffer.from(await doc.save());

    const srcLoaded = await PDFDocument.load(src);
    const origFontKeys = srcLoaded
      .getPage(0)
      .node.Resources()!
      .lookup(PDFName.of('Font'), PDFDict)
      .keys()
      .map((k) => k.toString());

    const renderBefore = await renderPages(asUpload(src), { dpi: 96 });
    const edited = await applyEdits(asUpload(src), {
      pages: [{ id: 'p0', source: 0 }],
      annotations: [
        {
          type: 'rect',
          pageId: 'p0',
          x: 0.1,
          y: 0.4,
          width: 0.3,
          height: 0.08,
          color: '#2563eb',
          fillColor: '#93c5fd',
          widthPt: 2,
        },
        {
          type: 'text',
          pageId: 'p0',
          x: 0.12,
          y: 0.44,
          text: 'ADDED VECTOR STAMP',
          color: '#1e3a8a',
          fontSize: 12,
          font: 'helvetica',
        },
      ],
    });

    // Independent text extraction confirms original text + new overlay text both present, zero raster XObjects injected
    const extracted = await extractTextIndependent(edited.data);
    expect(extracted[0]).toContain('Invoice #1042 - Amount Due: $500.00');
    expect(extracted[0]).toContain('Unaffected footer clause remains intact.');
    expect(extracted[0]).toContain('ADDED VECTOR STAMP');

    const outDoc = await PDFDocument.load(edited.data);
    expect(outDoc.getPageCount()).toBe(1);
    expect(outDoc.getPage(0).getMediaBox()).toEqual({ x: 0, y: 0, width: 595.28, height: 841.89 });
    const outFontKeys = outDoc
      .getPage(0)
      .node.Resources()!
      .lookup(PDFName.of('Font'), PDFDict)
      .keys()
      .map((k) => k.toString());
    for (const key of origFontKeys) {
      expect(outFontKeys).toContain(key);
    }
    const outXObj = outDoc.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    expect(outXObj ? outXObj.keys().length : 0).toBe(0); // Stage H #16: No silent rasterization

    // Visual pixel comparison: changes strictly confined inside [0.09..0.41, 0.39..0.49]
    const renderAfter = await renderPages(asUpload(edited.data), { dpi: 96 });
    const diff = await comparePixelRegions(
      dataUrlToBuffer(renderBefore[0].image),
      dataUrlToBuffer(renderAfter[0].image),
      { x: 0.09, y: 0.39, width: 0.33, height: 0.11 },
    );
    expect(diff.diffInside).toBeGreaterThan(200);
    expect(diff.diffOutside).toBe(0);

    // Stage G: Masked text replacement remains a visual mask (underlying text still present in stream)
    const block = renderBefore[0].textBlocks.find((b) => b.text.includes('$500.00'))!;
    const maskedEdit = await applyEdits(asUpload(src), {
      pages: [{ id: 'p0', source: 0 }],
      annotations: [
        {
          type: 'text',
          pageId: 'p0',
          x: block.x,
          y: block.y,
          text: 'Invoice #1042 - Amount Due: $750.00',
          color: '#111827',
          fontSize: block.fontSize,
          font: block.font,
          mask: { x: block.boxX, y: block.boxY, width: block.boxWidth, height: block.boxHeight },
        },
      ],
    });
    const maskedTexts = await extractTextIndependent(maskedEdit.data);
    expect(maskedTexts[0]).toContain('$500.00');
    expect(maskedTexts[0]).toContain('$750.00');
  });

  // ---------------------------------------------------------------------------
  // F06, F08, F09: Rotated pages, Non-zero MediaBox, CropBox variations
  // ---------------------------------------------------------------------------
  it('F06, F08, F09: preserves non-zero MediaBox alignment, CropBox metadata, and CTM-projected rotated-page extraction (BUG-ED-002 fixed in Directive 008)', async () => {
    // F06: /Rotate 90 page — preserves rotation & text in-place and now extracts rotated view text blocks accurately
    const rotDoc = await PDFDocument.create();
    const font = await rotDoc.embedFont(StandardFonts.HelveticaBold);
    const rotPage = rotDoc.addPage([595, 842]);
    rotPage.setRotation(degrees(90));
    rotPage.drawText('Landscape Rotated Content', { x: 100, y: 400, size: 16, font });
    const rotBuf = Buffer.from(await rotDoc.save());

    const rotRender = await renderPages(asUpload(rotBuf), { dpi: 96 });
    // Architecturally updated in Directive 008: BUG-ED-002 is fixed via canonical CTM/rotation projection
    expect(rotRender[0].textBlocks.length).toBe(1);
    expect(rotRender[0].textBlocks[0].text).toContain('Landscape Rotated Content');
    const rotOut = await applyEdits(asUpload(rotBuf), { pages: [{ id: 'p0', source: 0 }] });
    const rotReloaded = await PDFDocument.load(rotOut.data);
    expect(rotReloaded.getPage(0).getRotation().angle).toBe(90);
    expect((await extractTextIndependent(rotOut.data))[0]).toContain('Landscape Rotated Content');

    // F08: Non-zero MediaBox [50, 100, 500, 700]
    const nzDoc = await PDFDocument.create();
    const nzFont = await nzDoc.embedFont(StandardFonts.Helvetica);
    const nzPage = nzDoc.addPage([595, 842]);
    nzPage.setMediaBox(50, 100, 500, 700);
    nzPage.setCropBox(50, 100, 500, 700);
    nzPage.drawText('Offset Origin Clause', { x: 100, y: 700, size: 14, font: nzFont });
    const nzBuf = Buffer.from(await nzDoc.save());

    const nzBefore = await renderPages(asUpload(nzBuf), { dpi: 96 });
    const nzBlk = nzBefore[0].textBlocks[0];
    expect(nzBlk.x).toBeCloseTo(0.1, 2);
    const nzEdited = await applyEdits(asUpload(nzBuf), {
      pages: [{ id: 'p0', source: 0 }],
      annotations: [
        {
          type: 'rect',
          pageId: 'p0',
          x: nzBlk.boxX,
          y: nzBlk.boxY,
          width: nzBlk.boxWidth,
          height: nzBlk.boxHeight,
          color: '#dc2626',
          widthPt: 2,
        },
      ],
    });
    const nzAfter = await renderPages(asUpload(nzEdited.data), { dpi: 96 });
    const nzDiff = await comparePixelRegions(
      dataUrlToBuffer(nzBefore[0].image),
      dataUrlToBuffer(nzAfter[0].image),
      { x: nzBlk.boxX - 0.02, y: nzBlk.boxY - 0.02, width: nzBlk.boxWidth + 0.04, height: nzBlk.boxHeight + 0.04 },
    );
    expect(nzDiff.diffInside).toBeGreaterThan(100);
    expect(nzDiff.diffOutside).toBe(0);

    // F09: CropBox != MediaBox — preserves boxes on uncropped save, and structural crop keeps underlying stream bytes
    const cbDoc = await PDFDocument.create();
    const cbFont = await cbDoc.embedFont(StandardFonts.Helvetica);
    const cbPage = cbDoc.addPage([600, 800]);
    cbPage.setCropBox(60, 80, 480, 640);
    cbPage.drawText('MARGIN_NOTE_OUTSIDE_CROP', { x: 12, y: 770, size: 11, font: cbFont });
    cbPage.drawText('VISIBLE_BODY_TEXT', { x: 100, y: 650, size: 14, font: cbFont });
    const cbBuf = Buffer.from(await cbDoc.save());

    const cbEdited = await applyEdits(asUpload(cbBuf), {
      pages: [{ id: 'p0', source: 0 }],
      annotations: [{ type: 'highlight', pageId: 'p0', x: 0.15, y: 0.15, width: 0.3, height: 0.05, color: '#facc15' }],
    });
    const cbOutDoc = await PDFDocument.load(cbEdited.data);
    expect(cbOutDoc.getPage(0).getMediaBox()).toEqual({ x: 0, y: 0, width: 600, height: 800 });
    expect(cbOutDoc.getPage(0).getCropBox()).toEqual({ x: 60, y: 80, width: 480, height: 640 });
  });

  // ---------------------------------------------------------------------------
  // F10 & F19: Embedded raster images & scanned documents (Isolated Subprocess BUG-ED-001 Containment)
  // ---------------------------------------------------------------------------
  it('F10 & F19: preserves embedded raster XObjects on non-destructive export while isolating legacy renderer crash (BUG-ED-001) in child worker subprocess', async () => {
    const samplePng = await sharp({
      create: { width: 48, height: 32, channels: 3, background: { r: 30, g: 110, b: 210 } },
    })
      .png()
      .toBuffer();
    const overlayDataUrl = `data:image/png;base64,${samplePng.toString('base64')}`;

    // F10: Vector + embedded raster image PDF
    const f10Doc = await PDFDocument.create();
    const f10Font = await f10Doc.embedFont(StandardFonts.Helvetica);
    const embImg = await f10Doc.embedPng(samplePng);
    const f10Page = f10Doc.addPage([400, 300]);
    f10Page.drawImage(embImg, { x: 40, y: 180, width: 96, height: 64 });
    f10Page.drawText('Figure 1: Embedded Diagram', { x: 40, y: 150, size: 12, font: f10Font });
    const f10Buf = Buffer.from(await f10Doc.save());

    // Preflight succeeds safely in-memory without invoking @napi-rs/canvas
    const f10Preflight = await inspectPdfPreflight(asUpload(f10Buf));
    expect(f10Preflight.hasEmbeddedRasterImages).toBe(true);
    expect(f10Preflight.rasterImageCount).toBe(1);

    // Non-destructive export preserves existing image XObject + text + adds new stamp & image
    const f10Edited = await applyEdits(asUpload(f10Buf), {
      pages: [{ id: 'p0', source: 0 }],
      annotations: [
        { type: 'stamp', pageId: 'p0', x: 0.55, y: 0.2, width: 0.3, height: 0.1, label: 'VERIFIED', color: '#16a34a' },
        { type: 'image', pageId: 'p0', x: 0.55, y: 0.5, width: 0.2, height: 0.15, dataUrl: overlayDataUrl },
      ],
    });
    const f10OutDoc = await PDFDocument.load(f10Edited.data);
    const xObjKeys = f10OutDoc
      .getPage(0)
      .node.Resources()!
      .lookup(PDFName.of('XObject'), PDFDict)
      .keys();
    expect(xObjKeys.length).toBe(2);
    expect((await extractTextIndependent(f10Edited.data))[0]).toContain('Figure 1: Embedded Diagram');
    expect((await extractTextIndependent(f10Edited.data))[0]).toContain('VERIFIED');

    // F19: Scanned raster-only page
    const f19Doc = await PDFDocument.create();
    const f19Img = await f19Doc.embedPng(samplePng);
    f19Doc.addPage([400, 300]).drawImage(f19Img, { x: 0, y: 0, width: 400, height: 300 });
    const f19Buf = Buffer.from(await f19Doc.save());
    const f19Edited = await applyEdits(asUpload(f19Buf), {
      pages: [{ id: 'p0', source: 0 }],
      annotations: [{ type: 'text', pageId: 'p0', x: 0.1, y: 0.1, text: 'Scan Note', color: '#dc2626', fontSize: 12, font: 'helvetica' }],
    });
    expect((await extractTextIndependent(f19Edited.data))[0]).toContain('Scan Note');

    // Architecturally updated in Directive 008: normal editor rendering moved to browser PDF.js, and legacy
    // server edit-render deterministically blocks raster-XObject PDFs BEFORE @napi-rs/canvas (422 LEGACY_RENDER_RASTER_BLOCKED)
    // so the Windows native 0xC0000005 worker crash (BUG-ED-001) can never be triggered.
    await expect(
      documentExecutionService.executeEditRender({
        subjectKey: 'test:f10-isolated',
        operation: 'edit-render',
        files: [asUpload(f10Buf)],
        options: { dpi: 90 },
        timeoutMs: 15_000,
      }),
    ).rejects.toMatchObject({
      status: 422,
      code: 'LEGACY_RENDER_RASTER_BLOCKED',
    });
  });

  // ---------------------------------------------------------------------------
  // F11 & Stage F / Stage H #6 & #15: Interactive AcroForm Preservation & No Silent Flattening
  // ---------------------------------------------------------------------------
  it('F11: preserves TextFields, CheckBoxes, RadioGroups, Dropdowns, values, options, appearance streams, and parent-child hierarchies without silent flattening', async () => {
    const doc = await PDFDocument.create();
    const helv = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([595, 842]);
    const form = doc.getForm();

    // Hierarchical field name ('applicant.full_name' creates parent 'applicant' -> child 'full_name')
    const tf = form.createTextField('applicant.full_name');
    tf.setText('Priya Sharma');
    tf.addToPage(page, { x: 80, y: 720, width: 220, height: 24 });

    const cb = form.createCheckBox('agree_terms');
    cb.check();
    cb.addToPage(page, { x: 80, y: 670, width: 18, height: 18 });

    const rg = form.createRadioGroup('plan_tier');
    rg.addOptionToPage('pro', page, { x: 80, y: 620, width: 18, height: 18 });
    rg.addOptionToPage('enterprise', page, { x: 140, y: 620, width: 18, height: 18 });
    rg.select('pro');

    const dd = form.createDropdown('country');
    dd.addOptions(['India', 'Germany', 'Japan']);
    dd.select('Germany');
    dd.addToPage(page, { x: 80, y: 560, width: 180, height: 24 });

    form.updateFieldAppearances(helv);
    const srcBuf = Buffer.from(await doc.save());

    // Capture original /AP /N indirect stream reference on 'agree_terms' widget before edit
    const beforeDoc = await PDFDocument.load(srcBuf, { updateMetadata: false });
    const beforeWidget = beforeDoc.getForm().getCheckBox('agree_terms').acroField.getWidgets()[0];
    const beforeApRef = beforeWidget.dict.lookupMaybe(PDFName.of('AP'), PDFDict)?.get(PDFName.of('N'))?.toString();
    expect(beforeApRef).toBeTruthy();

    // Preflight inspection
    const preflightRes = await request(app).post('/api/edit/preflight').attach('file', srcBuf, 'form.pdf');
    expect(preflightRes.status).toBe(200);
    expect(preflightRes.body.preflight.hasAcroForm).toBe(true);
    expect(preflightRes.body.preflight.acroFormFieldCount).toBe(4);
    expect(preflightRes.body.preflight.acroFormFieldTypes).toEqual(['checkbox', 'choice', 'radio', 'text']);
    expect(preflightRes.body.preflight.restrictions.canModifyInteractiveFields).toBe(false);

    // Apply unrelated edits (text overlay + vector highlight + external link)
    const editRes = await request(app)
      .post('/api/edit/apply')
      .buffer(true)
      .parse(binaryParser)
      .field(
        'operations',
        JSON.stringify({
          pages: [{ id: 'p0', source: 0 }],
          annotations: [
            { type: 'text', pageId: 'p0', x: 0.13, y: 0.08, text: 'Form Header Stamp', color: '#1d4ed8', fontSize: 13, font: 'helvetica' },
            { type: 'highlight', pageId: 'p0', x: 0.13, y: 0.5, width: 0.4, height: 0.04, color: '#fde047' },
            { type: 'link', pageId: 'p0', x: 0.13, y: 0.6, width: 0.3, height: 0.04, url: 'https://pdfly.example.com/help' },
          ],
        }),
      )
      .attach('file', srcBuf, 'form.pdf');
    expect(editRes.status).toBe(200);

    // Verify full AcroForm preservation via pdf-lib
    const afterDoc = await PDFDocument.load(editRes.body, { updateMetadata: false });
    const afterForm = afterDoc.getForm();
    expect(afterForm.getFields().map((f) => f.getName()).sort()).toEqual([
      'agree_terms',
      'applicant.full_name',
      'country',
      'plan_tier',
    ]);
    expect(afterForm.getTextField('applicant.full_name').getText()).toBe('Priya Sharma');
    expect(afterForm.getCheckBox('agree_terms').isChecked()).toBe(true);
    expect(afterForm.getRadioGroup('plan_tier').getSelected()).toBe('pro');
    expect(afterForm.getDropdown('country').getOptions()).toEqual(['India', 'Germany', 'Japan']);
    expect(afterForm.getDropdown('country').getSelected()).toEqual(['Germany']);

    // Verify parent-child relationship ('applicant' parent -> 'full_name' child) & exact /AP /N ref preserved
    const childDict = afterForm.getTextField('applicant.full_name').acroField.dict;
    const parentDict = childDict.lookupMaybe(PDFName.of('Parent'), PDFDict);
    expect(parentDict).toBeDefined();
    const parentT = parentDict?.get(PDFName.of('T'));
    const parentName =
      parentT instanceof PDFHexString || parentT instanceof PDFString ? parentT.decodeText() : '';
    expect(parentName).toBe('applicant');

    const afterWidget = afterForm.getCheckBox('agree_terms').acroField.getWidgets()[0];
    const afterApRef = afterWidget.dict.lookupMaybe(PDFName.of('AP'), PDFDict)?.get(PDFName.of('N'))?.toString();
    expect(afterApRef).toBe(beforeApRef);

    // Verify via independent pdfjs-dist parser that interactive Widget annotations + Link coexist
    const pdfjsAnnots = await extractAnnotationsIndependent(editRes.body, 1);
    const widgets = pdfjsAnnots.filter((a) => a.subtype === 'Widget');
    const links = pdfjsAnnots.filter((a) => a.subtype === 'Link');
    expect(widgets.length).toBe(5); // 1 text + 1 checkbox + 2 radio options + 1 dropdown
    expect(links.length).toBe(1);

    // Attempting destructive field-overlay mutation on AcroForm PDF must reject with 409
    const blockedRes = await request(app)
      .post('/api/edit/apply')
      .field(
        'operations',
        JSON.stringify({
          pages: [{ id: 'p0', source: 0 }],
          annotations: [
            { type: 'field', pageId: 'p0', x: 0.13, y: 0.12, width: 0.3, height: 0.04, value: 'Overwrite', color: '#000000', fontSize: 12 },
          ],
        }),
      )
      .attach('file', srcBuf, 'form.pdf');
    expect(blockedRes.status).toBe(409);
    expect(blockedRes.body.code).toBe('INTERACTIVE_FORM_EDITING_RESTRICTED');
  });

  // ---------------------------------------------------------------------------
  // F12, F13, F14: Existing annotations, Outlines/Bookmarks, Named Destinations & Hyperlinks
  // ---------------------------------------------------------------------------
  it('F12, F13, F14: preserves existing annotations, bookmark outline chains, named destinations, and internal/external hyperlinks with verified target PDFRefs', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const p1 = doc.addPage([595, 842]);
    const p2 = doc.addPage([595, 842]);
    p1.drawText('Chapter 1: Overview', { x: 72, y: 760, size: 16, font });
    p2.drawText('Chapter 2: Appendix A', { x: 72, y: 760, size: 16, font });

    // Existing annotations on Page 1: /Highlight, /Text comment, external /Link, internal /Link -> Page 2
    const hlRef = doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Highlight',
        Rect: [72, 756, 220, 776],
        QuadPoints: [72, 776, 220, 776, 72, 756, 220, 756],
        C: [1, 0.9, 0.2],
      }),
    );
    const txtRef = doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Text',
        Rect: [240, 756, 260, 776],
        Contents: PDFString.of('Reviewer Margin Comment'),
      }),
    );
    const extLinkRef = doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [72, 700, 220, 720],
        Border: [0, 0, 0],
        A: { Type: 'Action', S: 'URI', URI: PDFString.of('https://existing.example.org/spec') },
      }),
    );
    const intLinkRef = doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [72, 660, 220, 680],
        Border: [0, 0, 0],
        Dest: [p2.ref, PDFName.of('Fit')],
      }),
    );
    p1.node.set(PDFName.of('Annots'), doc.context.obj([hlRef, txtRef, extLinkRef, intLinkRef]));

    // Outlines chain: Chapter 1 -> p1.ref, Chapter 2 -> p2.ref
    const item2Ref = doc.context.register(
      doc.context.obj({
        Title: PDFString.of('Chapter 2'),
        Dest: [p2.ref, PDFName.of('Fit')],
      }),
    );
    const item1Ref = doc.context.register(
      doc.context.obj({
        Title: PDFString.of('Chapter 1'),
        Dest: [p1.ref, PDFName.of('Fit')],
        Next: item2Ref,
      }),
    );
    const outlinesRef = doc.context.register(
      doc.context.obj({
        Type: 'Outlines',
        First: item1Ref,
        Last: item2Ref,
        Count: 2,
      }),
    );
    doc.catalog.set(PDFName.of('Outlines'), outlinesRef);

    // Named destination '/Names /Dests' -> 'appendix-a' -> p2.ref
    const destsTree = doc.context.obj({
      Names: [PDFString.of('appendix-a'), doc.context.obj([p2.ref, PDFName.of('XYZ'), null, null, null])],
    });
    doc.catalog.set(PDFName.of('Names'), doc.context.obj({ Dests: doc.context.register(destsTree) }));

    const srcBuf = Buffer.from(await doc.save({ useObjectStreams: false }));

    const edited = await applyEdits(asUpload(srcBuf), {
      pages: [
        { id: 'p0', source: 0 },
        { id: 'p1', source: 1, rotation: 90 },
      ],
      annotations: [
        { type: 'link', pageId: 'p0', x: 0.12, y: 0.4, width: 0.25, height: 0.04, url: 'https://pdfly.example.com' },
        { type: 'link', pageId: 'p0', x: 0.12, y: 0.5, width: 0.25, height: 0.04, targetPage: 2 },
      ],
    });

    const outDoc = await PDFDocument.load(edited.data, { updateMetadata: false });
    const outP1Ref = outDoc.getPage(0).ref;
    const outP2Ref = outDoc.getPage(1).ref;
    expect(outDoc.getPage(1).getRotation().angle).toBe(90);

    // Verify Outlines not only exist in Catalog, but First & Next Dest[0] point to live page PDFRefs!
    const outOutlines = outDoc.catalog.lookup(PDFName.of('Outlines'), PDFDict);
    const outFirst = outOutlines.lookup(PDFName.of('First'), PDFDict);
    const outSecond = outFirst.lookup(PDFName.of('Next'), PDFDict);
    expect(outFirst.lookup(PDFName.of('Title'), PDFString).decodeText()).toBe('Chapter 1');
    expect(outFirst.lookup(PDFName.of('Dest'), PDFArray).get(0)).toBe(outP1Ref);
    expect(outSecond.lookup(PDFName.of('Title'), PDFString).decodeText()).toBe('Chapter 2');
    expect(outSecond.lookup(PDFName.of('Dest'), PDFArray).get(0)).toBe(outP2Ref);

    // Verify Named Destination still points to live Page 2 PDFRef
    const outDests = outDoc.catalog
      .lookup(PDFName.of('Names'), PDFDict)
      .lookup(PDFName.of('Dests'), PDFDict)
      .lookup(PDFName.of('Names'), PDFArray);
    expect((outDests.get(1) as PDFArray).get(0)).toBe(outP2Ref);

    // Independent pdfjs verification of all 6 annotations on Page 1 (Highlight, Text, 2 existing Links, 2 new Links)
    const p1Annots = await extractAnnotationsIndependent(edited.data, 1);
    expect(p1Annots.some((a) => a.subtype === 'Highlight')).toBe(true);
    expect(p1Annots.some((a) => a.subtype === 'Text' && a.contentsObj?.str === 'Reviewer Margin Comment')).toBe(true);
    const urls = p1Annots.filter((a) => a.subtype === 'Link' && a.url).map((a) => a.url);
    expect(urls).toContain('https://existing.example.org/spec');
    expect(urls).toContain('https://pdfly.example.com/');
    const internalLinks = p1Annots.filter((a) => a.subtype === 'Link' && !a.url);
    expect(internalLinks.length).toBe(2);
  });

  // ---------------------------------------------------------------------------
  // F15 & Stage H #7 & #8: Tagged PDF, Embedded Attachments, Metadata, PageLabels & OCG Preservation
  // ---------------------------------------------------------------------------
  it('F15 & Stage H #7-#9: preserves StructTreeRoot (/Pg references), MarkInfo, EmbeddedFiles attachments, Metadata, PageLabels, and OCG layers verbatim', async () => {
    const doc = await PDFDocument.create();
    doc.setTitle('Board Resolution 2026-09');
    doc.setAuthor('Corporate Secretary');
    doc.setSubject('Governance');
    doc.setKeywords(['board', 'resolution']);
    doc.setCreator('EnterpriseDMS 4.2');
    doc.setProducer('TypesetterPro 9.1');

    const font = await doc.embedFont(StandardFonts.TimesRoman);
    const p1 = doc.addPage([595, 842]);
    p1.drawText('Tagged Accessible Resolution Body', { x: 72, y: 740, size: 14, font });

    // Tagged PDF structure (/MarkInfo + /StructTreeRoot -> StructElem with /Pg -> p1.ref)
    doc.catalog.set(PDFName.of('MarkInfo'), doc.context.obj({ Marked: true }));
    const structElemRef = doc.context.register(
      doc.context.obj({
        Type: 'StructElem',
        S: PDFName.of('P'),
        Pg: p1.ref,
        K: [0],
      }),
    );
    const structRootRef = doc.context.register(
      doc.context.obj({
        Type: 'StructTreeRoot',
        K: [structElemRef],
      }),
    );
    doc.catalog.set(PDFName.of('StructTreeRoot'), structRootRef);

    // Embedded file attachment (/Names /EmbeddedFiles + /AF)
    const filePayload = Buffer.from('ANNEX-B-RAW-DATA-2026', 'utf8');
    const compPayload = zlib.deflateSync(filePayload);
    const efStreamRef = doc.context.register(
      PDFRawStream.of(
        doc.context.obj({ Type: 'EmbeddedFile', Filter: 'FlateDecode', Length: compPayload.length }),
        compPayload,
      ),
    );
    const fileSpecRef = doc.context.register(
      doc.context.obj({
        Type: 'Filespec',
        F: PDFString.of('annex-b.txt'),
        UF: PDFString.of('annex-b.txt'),
        EF: { F: efStreamRef },
      }),
    );
    doc.catalog.set(
      PDFName.of('Names'),
      doc.context.obj({
        EmbeddedFiles: doc.context.register(
          doc.context.obj({ Names: [PDFString.of('annex-b.txt'), fileSpecRef] }),
        ),
      }),
    );
    doc.catalog.set(PDFName.of('AF'), doc.context.obj([fileSpecRef]));

    // PageLabels & Optional Content Groups (/OCProperties)
    doc.catalog.set(
      PDFName.of('PageLabels'),
      doc.context.register(doc.context.obj({ Nums: [0, { S: PDFName.of('r') }] })),
    );
    const ocgRef = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('WatermarkLayer') }));
    doc.catalog.set(PDFName.of('OCProperties'), doc.context.obj({ OCGs: [ocgRef], D: { ON: [ocgRef] } }));

    const srcBuf = Buffer.from(await doc.save({ useObjectStreams: false }));

    const preflight = await inspectPdfPreflight(asUpload(srcBuf));
    expect(preflight.hasStructTree).toBe(true);
    expect(preflight.hasMarkInfo).toBe(true);
    expect(preflight.isMarkedContent).toBe(true);
    expect(preflight.hasEmbeddedAttachments).toBe(true);
    expect(preflight.hasPageLabels).toBe(true);
    expect(preflight.hasOptionalContent).toBe(true);

    const edited = await applyEdits(asUpload(srcBuf), {
      pages: [{ id: 'p0', source: 0 }],
      annotations: [{ type: 'text', pageId: 'p0', x: 0.12, y: 0.25, text: 'Marginalia', color: '#000000', fontSize: 11, font: 'times' }],
    });

    const outDoc = await PDFDocument.load(edited.data, { updateMetadata: false });
    // Metadata preserved verbatim (NOT overwritten with 'Edited with PDFly' or 'PDFly')
    expect(outDoc.getTitle()).toBe('Board Resolution 2026-09');
    expect(outDoc.getAuthor()).toBe('Corporate Secretary');
    expect(outDoc.getSubject()).toBe('Governance');
    expect(outDoc.getCreator()).toBe('EnterpriseDMS 4.2');
    expect(outDoc.getProducer()).toBe('TypesetterPro 9.1');

    // Tagged structure & /Pg page reference integrity
    expect(outDoc.catalog.lookup(PDFName.of('MarkInfo'), PDFDict).get(PDFName.of('Marked'))?.toString()).toBe('true');
    const outStructRoot = outDoc.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
    const outElem = outDoc.context.lookup((outStructRoot.lookup(PDFName.of('K'), PDFArray)).get(0), PDFDict);
    expect(outElem.get(PDFName.of('Pg'))).toBe(outDoc.getPage(0).ref);

    // Embedded attachment binary payload integrity
    const outNamesArr = outDoc.catalog
      .lookup(PDFName.of('Names'), PDFDict)
      .lookup(PDFName.of('EmbeddedFiles'), PDFDict)
      .lookup(PDFName.of('Names'), PDFArray);
    const outSpec = outDoc.context.lookup(outNamesArr.get(1), PDFDict);
    const outEfRef = outSpec.lookup(PDFName.of('EF'), PDFDict).get(PDFName.of('F')) as PDFRef;
    const outEfStream = outDoc.context.lookup(outEfRef) as PDFRawStream;
    const restoredAttachment = zlib.inflateSync(Buffer.from(outEfStream.contents)).toString('utf8');
    expect(restoredAttachment).toBe('ANNEX-B-RAW-DATA-2026');

    // PageLabels & OCProperties preserved
    expect(outDoc.catalog.has(PDFName.of('PageLabels'))).toBe(true);
    expect(outDoc.catalog.has(PDFName.of('OCProperties'))).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // F16 & Stage C / Stage H #10-#12: Digital Signature & Certification Protection
  // ---------------------------------------------------------------------------
  it('F16: detects digital signatures, DocMDP certifications, and FieldMDP locks, permits safe viewing, and blocks all API edit attempts with SIGNED_PDF_EDITING_UNSUPPORTED', async () => {
    const signedPdf = await buildSignedPdfFixture();
    const certifiedPdf = await buildSignedPdfFixture({ certifiedDocMdp: 1, withFieldMdp: true });
    const origSha = Buffer.from(signedPdf);

    // 1. Safe viewing works on signed text/vector PDF and returns preflight signature warning
    const renderRes = await request(app)
      .post('/api/edit/render')
      .field('dpi', '90')
      .attach('file', signedPdf, 'signed.pdf');
    expect(renderRes.status).toBe(200);
    expect(renderRes.body.pageCount).toBe(1);
    expect(renderRes.body.preflight.hasDigitalSignature).toBe(true);
    expect(renderRes.body.preflight.hasByteRange).toBe(true);
    expect(renderRes.body.preflight.restrictions.canModify).toBe(false);
    expect(renderRes.body.preflight.restrictions.blockedReasonCode).toBe('SIGNED_PDF_EDITING_UNSUPPORTED');

    // 2. Certified PDF preflight reports DocMDP P=1 and FieldMDP
    const certPreflightRes = await request(app)
      .post('/api/edit/preflight')
      .attach('file', certifiedPdf, 'certified.pdf');
    expect(certPreflightRes.status).toBe(200);
    expect(certPreflightRes.body.preflight.hasCertificationSignature).toBe(true);
    expect(certPreflightRes.body.preflight.docMdpPermission).toBe(1);
    expect(certPreflightRes.body.preflight.hasFieldMdp).toBe(true);

    // 3. Direct API edit attempt (even with attempted bypass flags) is rejected at backend with 409
    const directBypassAttempt = await request(app)
      .post('/api/edit/apply')
      .field('force', 'true')
      .field('confirmInvalidateSignature', 'true')
      .field(
        'operations',
        JSON.stringify({
          pages: [{ id: 'p0', source: 0 }],
          annotations: [{ type: 'text', pageId: 'p0', x: 0.2, y: 0.2, text: 'Tamper', color: '#000000', fontSize: 12, font: 'helvetica' }],
        }),
      )
      .attach('file', signedPdf, 'signed.pdf');
    expect(directBypassAttempt.status).toBe(409);
    expect(directBypassAttempt.body.code).toBe('SIGNED_PDF_EDITING_UNSUPPORTED');

    const certApplyAttempt = await request(app)
      .post('/api/edit/apply')
      .field('operations', JSON.stringify({ pages: [{ id: 'p0', source: 0, rotation: 90 }] }))
      .attach('file', certifiedPdf, 'certified.pdf');
    expect(certApplyAttempt.status).toBe(409);
    expect(certApplyAttempt.body.code).toBe('SIGNED_PDF_EDITING_UNSUPPORTED');

    // Original buffer remains byte-for-byte untouched
    expect(Buffer.compare(signedPdf, origSha)).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // F17, F18, F20 & Stage H #13: Encrypted, Multilingual, Large 60p, & Unsupported Structures
  // ---------------------------------------------------------------------------
  it('F17, F18, F20 & Stage H #13: handles encrypted PDFs, XFA/Collection unsupported structures, passive JS detection, 60-page non-destructive save, and classifies F18 Unicode fallback', async () => {
    // F17: Encrypted PDF
    const plainDoc = await PDFDocument.create();
    const f = await plainDoc.embedFont(StandardFonts.Helvetica);
    plainDoc.addPage([400, 300]).drawText('Secret', { x: 40, y: 200, size: 12, font: f });
    const plainBytes = Buffer.from(await plainDoc.save({ useObjectStreams: false }));
    const encBytes = await encryptPdfDocument(plainBytes, {
      userPassword: 'user123',
      ownerPassword: 'owner456',
    });

    const encPreflight = await inspectPdfPreflight(asUpload(encBytes));
    expect(encPreflight.isEncrypted).toBe(true);
    expect(encPreflight.restrictions.blockedReasonCode).toBe('ENCRYPTED_PDF_UNSUPPORTED');
    await expect(applyEdits(asUpload(encBytes), { pages: [{ id: 'p0', source: 0 }] })).rejects.toMatchObject({
      status: 422,
      code: 'UNREADABLE_PDF',
    });

    // Stage H #13: Unsupported /XFA form & /Collection portfolio rejected with 422 UNSUPPORTED_PDF_STRUCTURE
    const xfaDoc = await PDFDocument.create();
    xfaDoc.addPage([400, 300]);
    xfaDoc.catalog.set(PDFName.of('AcroForm'), xfaDoc.context.obj({ XFA: [PDFString.of('template'), PDFString.of('<xdp/>')] }));
    const xfaBytes = Buffer.from(await xfaDoc.save());
    await expect(applyEdits(asUpload(xfaBytes), { pages: [{ id: 'p0', source: 0 }] })).rejects.toMatchObject({
      status: 422,
      code: 'UNSUPPORTED_PDF_STRUCTURE',
    });

    const colDoc = await PDFDocument.create();
    colDoc.addPage([400, 300]);
    colDoc.catalog.set(PDFName.of('Collection'), colDoc.context.obj({ Type: 'Collection' }));
    colDoc.catalog.set(
      PDFName.of('OpenAction'),
      colDoc.context.obj({ Type: 'Action', S: 'JavaScript', JS: PDFString.of('app.alert(1);') }),
    );
    const colBytes = Buffer.from(await colDoc.save());
    const colPreflight = await inspectPdfPreflight(asUpload(colBytes));
    expect(colPreflight.hasJavaScriptActions).toBe(true);
    expect(colPreflight.hasUnsupportedCollection).toBe(true);
    await expect(applyEdits(asUpload(colBytes), { pages: [{ id: 'p0', source: 0 }] })).rejects.toMatchObject({
      status: 422,
      code: 'UNSUPPORTED_PDF_STRUCTURE',
    });

    // F18: Multilingual text — explicitly classify known out-of-scope raster line fallback (BUG-ED-008, Phase E4)
    const mlOut = await applyEdits(asUpload(plainBytes), {
      pages: [{ id: 'p0', source: 0 }],
      annotations: [
        { type: 'text', pageId: 'p0', x: 0.1, y: 0.4, text: 'नमस्ते 안녕하세요 مرحبا', color: '#111827', fontSize: 13, font: 'helvetica' },
      ],
    });
    const mlLoaded = await PDFDocument.load(mlOut.data);
    const mlXObjs = mlLoaded.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    // Explicit out-of-scope classification: non-WinAnsi overlay currently emits 1 line-level PNG XObject while keeping original 'Secret' vector text selectable
    expect(mlXObjs?.keys().length).toBe(1);
    expect((await extractTextIndependent(mlOut.data))[0]).toContain('Secret');

    // F20: 60-page document non-destructive export + >60 cap
    const doc60 = await PDFDocument.create();
    const f60 = await doc60.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 60; i += 1) {
      doc60.addPage([400, 300]).drawText(`Clause Page ${i + 1}`, { x: 30, y: 240, size: 11, font: f60 });
    }
    const pFirst = doc60.getPage(0);
    doc60.catalog.set(
      PDFName.of('Outlines'),
      doc60.context.register(
        doc60.context.obj({
          Type: 'Outlines',
          First: doc60.context.register(doc60.context.obj({ Title: PDFString.of('Start'), Dest: [pFirst.ref, PDFName.of('Fit')] })),
          Count: 1,
        }),
      ),
    );
    const buf60 = Buffer.from(await doc60.save());
    const specs60: PageSpec[] = Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, source: i }));
    const edited60 = await applyEdits(asUpload(buf60), {
      pages: specs60,
      annotations: [{ type: 'text', pageId: 'p0', x: 0.1, y: 0.5, text: 'Cover Stamp', color: '#000000', fontSize: 12, font: 'helvetica' }],
    });
    const out60 = await PDFDocument.load(edited60.data);
    expect(out60.getPageCount()).toBe(60);
    expect(out60.catalog.has(PDFName.of('Outlines'))).toBe(true);

    const specs61: PageSpec[] = Array.from({ length: 61 }, (_, i) => ({ id: `p${i}`, source: null }));
    await expect(applyEdits(asUpload(buf60), { pages: specs61 })).rejects.toMatchObject({ status: 400 });
  });

  // ---------------------------------------------------------------------------
  // Stage E & Stage H #14: Structural Page Operation Reference Integrity & Shared Resources
  // ---------------------------------------------------------------------------
  it('Stage E & H #14: enforces structural page restrictions per document class while preserving references and shared resources on supported operations', async () => {
    // 1. Document with Outlines: Reorder & InsertBlank preserve exact chapter PDFRef targets; Delete is blocked (409)
    const outDocSrc = await PDFDocument.create();
    const f = await outDocSrc.embedFont(StandardFonts.Helvetica);
    const p0 = outDocSrc.addPage([400, 300]);
    const p1 = outDocSrc.addPage([400, 300]);
    p0.drawText('Page Alpha', { x: 30, y: 200, size: 12, font: f });
    p1.drawText('Page Beta', { x: 30, y: 200, size: 12, font: f });
    const chapBetaRef = outDocSrc.context.register(
      outDocSrc.context.obj({ Title: PDFString.of('Go Beta'), Dest: [p1.ref, PDFName.of('Fit')] }),
    );
    outDocSrc.catalog.set(
      PDFName.of('Outlines'),
      outDocSrc.context.register(outDocSrc.context.obj({ Type: 'Outlines', First: chapBetaRef, Last: chapBetaRef, Count: 1 })),
    );
    const outlineBuf = Buffer.from(await outDocSrc.save({ useObjectStreams: false }));

    // Delete page -> rejected with STRUCTURAL_PAGE_OP_UNSUPPORTED
    await expect(
      applyEdits(asUpload(outlineBuf), { pages: [{ id: 'only0', source: 0 }] }),
    ).rejects.toMatchObject({ status: 409, code: 'STRUCTURAL_PAGE_OP_UNSUPPORTED' });

    // Reorder [1, 0] + Insert blank -> allowed, and 'Go Beta' outline Dest[0] now points to new index 0's PDFRef!
    const reordered = await applyEdits(asUpload(outlineBuf), {
      pages: [
        { id: 'moved1', source: 1 },
        { id: 'blankMid', source: null, width: 400, height: 300 },
        { id: 'moved0', source: 0 },
      ],
    });
    const reorderedDoc = await PDFDocument.load(reordered.data, { updateMetadata: false });
    expect(reorderedDoc.getPageCount()).toBe(3);
    const betaDestRef = reorderedDoc.catalog
      .lookup(PDFName.of('Outlines'), PDFDict)
      .lookup(PDFName.of('First'), PDFDict)
      .lookup(PDFName.of('Dest'), PDFArray)
      .get(0);
    expect(betaDestRef).toBe(reorderedDoc.getPage(0).ref); // Beta is now page 0, and outline still targets Beta!
    const reorderedTexts = await extractTextIndependent(reordered.data);
    expect(reorderedTexts[0]).toContain('Page Beta');
    expect(reorderedTexts[2]).toContain('Page Alpha');

    // 2. Tagged PDF (/StructTreeRoot): ALL 4 structural page ops rejected (409)
    const taggedDoc = await PDFDocument.create();
    const tp0 = taggedDoc.addPage([400, 300]);
    const tp1 = taggedDoc.addPage([400, 300]);
    taggedDoc.catalog.set(
      PDFName.of('StructTreeRoot'),
      taggedDoc.context.register(taggedDoc.context.obj({ Type: 'StructTreeRoot', K: [{ Type: 'StructElem', S: PDFName.of('P'), Pg: tp0.ref }] })),
    );
    void tp1;
    const taggedBuf = Buffer.from(await taggedDoc.save());

    for (const badPages of [
      [{ id: 'a', source: 1 }, { id: 'b', source: 0 }], // reorder
      [{ id: 'a', source: 0 }], // delete
      [{ id: 'a', source: 0 }, { id: 'b', source: 1 }, { id: 'c', source: 0 }], // duplicate
      [{ id: 'a', source: 0 }, { id: 'b', source: 1 }, { id: 'c', source: null }], // insert blank
    ] as PageSpec[][]) {
      await expect(applyEdits(asUpload(taggedBuf), { pages: badPages })).rejects.toMatchObject({
        status: 409,
        code: 'STRUCTURAL_PAGE_OP_UNSUPPORTED',
      });
    }

    // 3. Shared /Resources indirect dictionary across 2 pages: overlay on Page 1 must not pollute Page 2's /Resources
    const sharedDoc = await PDFDocument.create();
    const sf = await sharedDoc.embedFont(StandardFonts.Courier);
    const sp1 = sharedDoc.addPage([400, 300]);
    const sp2 = sharedDoc.addPage([400, 300]);
    sp1.drawText('Shared Res Page 1', { x: 20, y: 200, size: 12, font: sf });
    sp2.drawText('Shared Res Page 2', { x: 20, y: 200, size: 12, font: sf });
    const seededShared = await PDFDocument.load(await sharedDoc.save({ useObjectStreams: false }), { updateMetadata: false });
    const sharedResRef = seededShared.context.register(seededShared.getPage(0).node.Resources()!);
    seededShared.getPage(0).node.set(PDFName.of('Resources'), sharedResRef);
    seededShared.getPage(1).node.set(PDFName.of('Resources'), sharedResRef);
    const sharedBuf = Buffer.from(await seededShared.save({ useObjectStreams: false }));

    const sharedOut = await applyEdits(asUpload(sharedBuf), {
      pages: [{ id: 'p0', source: 0 }, { id: 'p1', source: 1 }],
      annotations: [{ type: 'text', pageId: 'p0', x: 0.1, y: 0.5, text: 'Only Page 1', color: '#000000', fontSize: 14, font: 'times' }],
    });
    const sharedReloaded = await PDFDocument.load(sharedOut.data);
    const p1Fonts = sharedReloaded.getPage(0).node.Resources()!.lookup(PDFName.of('Font'), PDFDict).keys().length;
    const p2Fonts = sharedReloaded.getPage(1).node.Resources()!.lookup(PDFName.of('Font'), PDFDict).keys().length;
    expect(p1Fonts).toBeGreaterThan(p2Fonts);
    const sharedTexts = await extractTextIndependent(sharedOut.data);
    expect(sharedTexts[0]).toContain('Shared Res Page 1');
    expect(sharedTexts[0]).toContain('Only Page 1');
    expect(sharedTexts[1]).toBe('Shared Res Page 2');
  });

  // ---------------------------------------------------------------------------
  // Stage H #17 & #18: Auth/Quota Enforcement (incl. /api/edit/preflight) & Redaction Restrictions
  // ---------------------------------------------------------------------------
  it('Stage H #17 & #18: enforces auth, quota, and redaction restrictions across /api/edit/preflight, /render, and /apply', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 300]);
    const pdf = Buffer.from(await doc.save());

    // Redaction restriction (#18)
    const redactRes = await request(app)
      .post('/api/edit/apply')
      .field(
        'operations',
        JSON.stringify({
          pages: [{ id: 'p0', source: 0 }],
          annotations: [{ type: 'whiteout', pageId: 'p0', x: 0.1, y: 0.1, width: 0.2, height: 0.1, color: '#000000' }],
        }),
      )
      .attach('file', pdf, 'doc.pdf');
    expect(redactRes.status).toBe(400);
    expect(redactRes.body.code).toBe('EDITOR_REDACTION_DISABLED');

    // Auth gate (#17) across all 3 editor endpoints
    (config as { requireAuthForJobs: boolean }).requireAuthForJobs = true;
    const pfUnauth = await request(app).post('/api/edit/preflight').attach('file', pdf, 'doc.pdf');
    expect(pfUnauth.status).toBe(401);
    expect(pfUnauth.body.code).toBe('AUTH_REQUIRED');

    // Quota gate (#17) using an isolated synthetic user so prior tests in file do not affect count
    const regRes = await request(app)
      .post('/api/auth/register')
      .send({
        email: `d007-quota-${Date.now()}@example.test`,
        password: 'SynthUserPass!2026',
      });
    expect(regRes.status).toBe(201);
    const token = regRes.body.token as string;

    (config as { freeMonthlyJobQuota: number }).freeMonthlyJobQuota = 1;
    const ok1 = await request(app)
      .post('/api/edit/preflight')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', pdf, 'doc.pdf');
    expect(ok1.status).toBe(200);
    const overQuota = await request(app)
      .post('/api/edit/apply')
      .set('Authorization', `Bearer ${token}`)
      .field('operations', JSON.stringify({ pages: [{ id: 'p0', source: 0 }] }))
      .attach('file', pdf, 'doc.pdf');
    expect(overQuota.status).toBe(429);
    expect(overQuota.body.code).toBe('QUOTA_EXCEEDED');
  });
});
