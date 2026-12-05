import { PDFDocument } from 'pdf-lib';
import request from 'supertest';
import sharp from 'sharp';
import { createApp } from '../src/app';

const app = createApp();

async function makePdf(pageCount: number, name = 'sample.pdf'): Promise<{ buffer: Buffer; name: string }> {
  const document = await PDFDocument.create();
  for (let index = 0; index < pageCount; index += 1) {
    document.addPage([400, 600]);
  }
  return { buffer: Buffer.from(await document.save()), name };
}

async function makeImage(): Promise<Buffer> {
  return sharp({
    create: { width: 300, height: 200, channels: 3, background: { r: 30, g: 90, b: 180 } },
  })
    .png()
    .toBuffer();
}

function binaryParser(response: any, callback: (error: Error | null, body?: Buffer) => void) {
  const chunks: Buffer[] = [];
  response.on('data', (chunk: Buffer) => chunks.push(chunk));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
}

describe('PDFly API', () => {
  it('reports a healthy service', async () => {
    const response = await request(app).get('/api/health');
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
  });

  it('reports readiness without caching', async () => {
    const response = await request(app).get('/api/ready');
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
    expect(response.body.checks.memoryRssMb).toEqual(expect.any(Number));
    expect(response.body.checks.jobs).toMatchObject({
      active: 0,
      queued: 0,
      maxConcurrent: expect.any(Number),
      maxQueued: expect.any(Number),
    });
    expect(response.headers['cache-control']).toContain('no-store');
  });

  it('sets security and request-correlation headers', async () => {
    const response = await request(app).get('/api/health');
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    expect(response.headers['x-request-id']).toBeTruthy();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('merges PDFs in the order provided', async () => {
    const first = await makePdf(2, 'first.pdf');
    const second = await makePdf(1, 'second.pdf');

    const response = await request(app)
      .post('/api/merge')
      .attach('files', first.buffer, first.name)
      .attach('files', second.buffer, second.name);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/pdf');
    const merged = await PDFDocument.load(response.body);
    expect(merged.getPageCount()).toBe(3);
  });

  it('rejects a merge with only one file', async () => {
    const pdf = await makePdf(1);
    const response = await request(app).post('/api/merge').attach('files', pdf.buffer, pdf.name);
    expect(response.status).toBe(400);
  });

  it('splits every page into a zip archive', async () => {
    const pdf = await makePdf(3, 'doc.pdf');
    const response = await request(app)
      .post('/api/split')
      .buffer(true)
      .parse(binaryParser)
      .field('mode', 'pages')
      .attach('file', pdf.buffer, pdf.name);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/zip');
    expect(response.body.subarray(0, 2).toString()).toBe('PK');
    expect(response.body.includes(Buffer.from('doc-pages-2.pdf'))).toBe(true);
  });

  it('splits custom page ranges', async () => {
    const pdf = await makePdf(6, 'report.pdf');
    const response = await request(app)
      .post('/api/split')
      .buffer(true)
      .parse(binaryParser)
      .field('mode', 'ranges')
      .field('selection', '1-2\n4-5')
      .attach('file', pdf.buffer, pdf.name);

    expect(response.status).toBe(200);
    expect(response.body.includes(Buffer.from('report-pages-1-2.pdf'))).toBe(true);
    expect(response.body.includes(Buffer.from('report-pages-4-5.pdf'))).toBe(true);
  });

  it('rejects invalid page ranges', async () => {
    const pdf = await makePdf(2);
    const response = await request(app)
      .post('/api/split')
      .field('mode', 'pages')
      .field('selection', '9-12')
      .attach('file', pdf.buffer, pdf.name);

    expect(response.status).toBe(400);
    expect(response.body.error).toContain('outside this document');
  });

  it('rotates selected pages', async () => {
    const pdf = await makePdf(2);
    const response = await request(app)
      .post('/api/rotate')
      .field('degrees', '90')
      .field('selection', '2')
      .attach('file', pdf.buffer, pdf.name);

    expect(response.status).toBe(200);
    const rotated = await PDFDocument.load(response.body);
    expect(rotated.getPage(0).getRotation().angle).toBe(0);
    expect(rotated.getPage(1).getRotation().angle).toBe(90);
  });

  it('rejects an unsupported rotation value', async () => {
    const pdf = await makePdf(1);
    const response = await request(app)
      .post('/api/rotate')
      .field('degrees', '45')
      .attach('file', pdf.buffer, pdf.name);
    expect(response.status).toBe(400);
  });

  it('converts images into a PDF', async () => {
    const image = await makeImage();
    const response = await request(app)
      .post('/api/images-to-pdf')
      .field('pageSize', 'a4')
      .field('quality', '80')
      .attach('files', image, 'photo.png');

    expect(response.status).toBe(200);
    const converted = await PDFDocument.load(response.body);
    expect(converted.getPageCount()).toBe(1);
  });

  it('rejects a non-PDF upload to a PDF endpoint', async () => {
    const response = await request(app)
      .post('/api/compress')
      .attach('file', Buffer.from('not a real pdf'), 'fake.pdf');
    expect(response.status).toBe(415);
  });

  it('compresses a PDF and returns readable size headers', async () => {
    const image = await sharp({
      create: { width: 1800, height: 1200, channels: 3, background: { r: 12, g: 80, b: 160 } },
    })
      .jpeg({ quality: 95 })
      .toBuffer();
    const document = await PDFDocument.create();
    const page = document.addPage([600, 400]);
    page.drawImage(await document.embedJpg(image), { x: 0, y: 0, width: 600, height: 400 });

    const response = await request(app)
      .post('/api/compress')
      .field('level', 'strong')
      .attach('file', Buffer.from(await document.save()), 'scan.pdf');

    expect(response.status).toBe(200);
    expect(response.headers['x-pdfly-original-size']).toBeDefined();
    expect(response.headers['x-pdfly-images-optimized']).toBeDefined();
    const compressed = await PDFDocument.load(response.body);
    expect(compressed.getPageCount()).toBe(1);
  });

  it('returns 400 when no file is uploaded', async () => {
    const response = await request(app).post('/api/rotate').field('degrees', '90');
    expect(response.status).toBe(400);
  });

  it('converts a single-page PDF to JPG and multi-page PDF to ZIP', async () => {
    const single = await makePdf(1, 'one.pdf');
    const singleRes = await request(app)
      .post('/api/pdf-to-images')
      .buffer(true)
      .parse(binaryParser)
      .field('format', 'jpg')
      .field('dpi', '96')
      .attach('file', single.buffer, single.name);
    expect(singleRes.status).toBe(200);
    expect(singleRes.headers['content-type']).toContain('image/jpeg');

    const multi = await makePdf(2, 'two.pdf');
    const multiRes = await request(app)
      .post('/api/pdf-to-images')
      .buffer(true)
      .parse(binaryParser)
      .field('format', 'png')
      .field('dpi', '96')
      .attach('file', multi.buffer, multi.name);
    expect(multiRes.status).toBe(200);
    expect(multiRes.headers['content-type']).toContain('application/zip');
    expect(multiRes.body.subarray(0, 2).toString()).toBe('PK');
  });

  it('watermarks a PDF and adds page numbers', async () => {
    const pdf = await makePdf(3, 'contract.pdf');
    const wmRes = await request(app)
      .post('/api/watermark')
      .field('text', 'CONFIDENTIAL')
      .field('position', 'diagonal')
      .field('opacity', '30')
      .attach('file', pdf.buffer, pdf.name);
    expect(wmRes.status).toBe(200);
    const wmDoc = await PDFDocument.load(wmRes.body);
    expect(wmDoc.getPageCount()).toBe(3);

    const numRes = await request(app)
      .post('/api/page-numbers')
      .field('position', 'bottom-right')
      .field('format', 'page-x-of-y')
      .field('startFrom', '1')
      .attach('file', pdf.buffer, pdf.name);
    expect(numRes.status).toBe(200);
    const numDoc = await PDFDocument.load(numRes.body);
    expect(numDoc.getPageCount()).toBe(3);
  });

  it('removes unwanted pages and extracts ordered pages into a single PDF', async () => {
    const pdf = await makePdf(5, 'book.pdf');
    const removedRes = await request(app)
      .post('/api/remove-pages')
      .field('selection', '2, 4-5')
      .attach('file', pdf.buffer, pdf.name);
    expect(removedRes.status).toBe(200);
    const removedDoc = await PDFDocument.load(removedRes.body);
    expect(removedDoc.getPageCount()).toBe(2);

    const extractedRes = await request(app)
      .post('/api/extract-pages')
      .field('selection', '5, 1-2')
      .attach('file', pdf.buffer, pdf.name);
    expect(extractedRes.status).toBe(200);
    const extractedDoc = await PDFDocument.load(extractedRes.body);
    expect(extractedDoc.getPageCount()).toBe(3);
  });

  it('flattens PDFs in both form and grayscale raster modes', async () => {
    const pdf = await makePdf(2, 'form.pdf');
    const flatRes = await request(app)
      .post('/api/flatten')
      .field('mode', 'forms')
      .attach('file', pdf.buffer, pdf.name);
    expect(flatRes.status).toBe(200);

    const grayRes = await request(app)
      .post('/api/flatten')
      .field('mode', 'raster')
      .field('grayscale', 'true')
      .field('dpi', '90')
      .attach('file', pdf.buffer, pdf.name);
    expect(grayRes.status).toBe(200);
    const grayDoc = await PDFDocument.load(grayRes.body);
    expect(grayDoc.getPageCount()).toBe(2);
  });

  it('supports crop-pdf, header-footer, pdf-to-text, and metadata tools', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([500, 700]);
    page.drawText('Extractable sample line', { x: 50, y: 600, size: 14 });
    const buf = Buffer.from(await document.save());

    const cropRes = await request(app)
      .post('/api/crop-pdf')
      .field('top', '40')
      .field('bottom', '40')
      .field('left', '30')
      .field('right', '30')
      .attach('file', buf, 'doc.pdf');
    expect(cropRes.status).toBe(200);
    const croppedDoc = await PDFDocument.load(cropRes.body);
    expect(croppedDoc.getPage(0).getCropBox().width).toBeCloseTo(440, 0);

    const hfRes = await request(app)
      .post('/api/header-footer')
      .field('headerText', 'Confidential Case')
      .field('footerText', 'Page {page} of {total}')
      .attach('file', buf, 'doc.pdf');
    expect(hfRes.status).toBe(200);

    const txtRes = await request(app)
      .post('/api/pdf-to-text')
      .attach('file', buf, 'doc.pdf');
    expect(txtRes.status).toBe(200);
    expect(txtRes.text).toContain('Extractable sample line');

    const metaRes = await request(app)
      .post('/api/metadata')
      .field('title', 'Annual Report')
      .field('author', 'PDFly Team')
      .attach('file', buf, 'doc.pdf');
    expect(metaRes.status).toBe(200);
    const metaDoc = await PDFDocument.load(metaRes.body);
    expect(metaDoc.getTitle()).toBe('Annual Report');
    expect(metaDoc.getAuthor()).toBe('PDFly Team');
  });

  it('serves SEO sitemap.xml and robots.txt for all 30 tools', async () => {
    const robots = await request(app).get('/robots.txt');
    expect(robots.status).toBe(200);
    expect(robots.text).toContain('Sitemap:');

    const sitemap = await request(app).get('/sitemap.xml');
    expect(sitemap.status).toBe(200);
    expect(sitemap.text).toContain('/pdf-to-word');
    expect(sitemap.text).toContain('/protect-pdf');
    expect(sitemap.text).toContain('/privacy');
  });

  it('encrypts PDFs with protect-pdf and unlocks them with unlock-pdf', async () => {
    const document = await PDFDocument.create();
    const page = document.addPage([400, 300]);
    page.drawText('Top Secret Data', { x: 40, y: 200, size: 16 });
    const raw = Buffer.from(await document.save());

    const protectedRes = await request(app)
      .post('/api/protect-pdf')
      .buffer(true)
      .parse(binaryParser)
      .field('password', 'mySecret123')
      .attach('file', raw, 'secret.pdf');
    expect(protectedRes.status).toBe(200);

    // Without/wrong password -> must reject with 422 INVALID_PDF_PASSWORD
    const wrongUnlock = await request(app)
      .post('/api/unlock-pdf')
      .field('password', 'wrongpass')
      .attach('file', protectedRes.body, 'protected.pdf');
    expect(wrongUnlock.status).toBe(422);
    expect(wrongUnlock.body.code).toBe('INVALID_PDF_PASSWORD');

    // Encrypted PDF requiring fallback rasterization -> must block lossy unlock with 422 LOSSY_UNLOCK_BLOCKED
    const rightUnlock = await request(app)
      .post('/api/unlock-pdf')
      .field('password', 'mySecret123')
      .attach('file', protectedRes.body, 'protected.pdf');
    expect(rightUnlock.status).toBe(422);
    expect(rightUnlock.body.code).toBe('LOSSY_UNLOCK_BLOCKED');

    // Unencrypted PDF -> unlocks/cleans losslessly preserving selectable vector text
    const losslessUnlock = await request(app)
      .post('/api/unlock-pdf')
      .buffer(true)
      .parse(binaryParser)
      .attach('file', raw, 'plain.pdf');
    expect(losslessUnlock.status).toBe(200);
    const unlockedDoc = await PDFDocument.load(losslessUnlock.body);
    expect(unlockedDoc.getPageCount()).toBe(1);
  });

  it('runs organize, redact, compare, repair, pdfa, word, excel, ppt, office-to-pdf, and html-to-pdf', async () => {
    const docA = await PDFDocument.create();
    const p1 = docA.addPage([500, 700]);
    p1.drawText('Contact alice@example.com — Version 1', { x: 40, y: 620, size: 14 });
    docA.addPage([500, 700]);
    const bufA = Buffer.from(await docA.save());

    const docB = await PDFDocument.create();
    const pb = docB.addPage([500, 700]);
    pb.drawText('Contact bob@example.com — Version 2', { x: 40, y: 620, size: 14 });
    const bufB = Buffer.from(await docB.save());

    const orgRes = await request(app)
      .post('/api/organize-pdf')
      .field('order', '2, blank, 1')
      .attach('file', bufA, 'a.pdf');
    expect(orgRes.status).toBe(200);
    expect((await PDFDocument.load(orgRes.body)).getPageCount()).toBe(3);

    const redRes = await request(app)
      .post('/api/redact-pdf')
      .buffer(true)
      .parse(binaryParser)
      .field('terms', 'Version 1')
      .field('redactEmails', 'true')
      .attach('file', bufA, 'a.pdf');
    expect(redRes.status).toBe(200);
    // Cryptographic & extraction proof: redacted strings must NOT exist in raw PDF bytes or text streams!
    expect(redRes.body.includes(Buffer.from('alice@example.com'))).toBe(false);
    expect(redRes.body.includes(Buffer.from('Version 1'))).toBe(false);
    const redactedTextRes = await request(app)
      .post('/api/pdf-to-text')
      .attach('file', redRes.body, 'redacted.pdf');
    expect(redactedTextRes.status).toBe(200);
    expect(redactedTextRes.text).not.toContain('alice@example.com');
    expect(redactedTextRes.text).not.toContain('Version 1');

    const cmpRes = await request(app)
      .post('/api/compare-pdf')
      .attach('files', bufA, 'a.pdf')
      .attach('files', bufB, 'b.pdf');
    expect(cmpRes.status).toBe(200);

    const repRes = await request(app).post('/api/repair-pdf').attach('file', bufA, 'a.pdf');
    expect(repRes.status).toBe(200);

    const pdfaRes = await request(app)
      .post('/api/pdf-to-pdfa')
      .field('title', 'Archive Record')
      .attach('file', bufA, 'a.pdf');
    expect(pdfaRes.status).toBe(503);
    expect(pdfaRes.body.code).toBe('PDFA_TEMPORARILY_DISABLED');

    const wordRes = await request(app)
      .post('/api/pdf-to-word')
      .buffer(true)
      .parse(binaryParser)
      .attach('file', bufA, 'a.pdf');
    expect(wordRes.status).toBe(200);
    expect(wordRes.body.subarray(0, 2).toString()).toBe('PK');

    // Round-trip that generated .docx straight back into office-to-pdf!
    const docxToPdfRes = await request(app)
      .post('/api/office-to-pdf')
      .attach('file', wordRes.body, 'roundtrip.docx');
    expect(docxToPdfRes.status).toBe(200);

    const excelRes = await request(app)
      .post('/api/pdf-to-excel')
      .buffer(true)
      .parse(binaryParser)
      .attach('file', bufA, 'a.pdf');
    expect(excelRes.status).toBe(200);
    expect(excelRes.body.subarray(0, 2).toString()).toBe('PK');

    const pptRes = await request(app)
      .post('/api/pdf-to-ppt')
      .buffer(true)
      .parse(binaryParser)
      .attach('file', bufB, 'b.pdf');
    expect(pptRes.status).toBe(200);
    expect(pptRes.body.subarray(0, 2).toString()).toBe('PK');

    const htmlRes = await request(app)
      .post('/api/html-to-pdf')
      .attach('file', Buffer.from('<h1>Invoice</h1><p>Total due: $50</p>', 'utf8'), 'page.html');
    expect(htmlRes.status).toBe(200);

    // Malformed / hostile PDF bytes must reject cleanly with 422 instead of crashing
    const corruptPdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Broken /Stream >>\ngarbage-xref', 'utf8');
    const badMerge = await request(app)
      .post('/api/rotate')
      .field('degrees', '90')
      .attach('file', corruptPdf, 'corrupt.pdf');
    expect(badMerge.status).toBe(422);

    // Crafted DOCX ZIP-bomb header (100 B compressed claiming 200 MB uncompressed = 2,000,000:1 ratio) must be blocked with 413
    const fakeZipBomb = Buffer.alloc(98);
    // Central directory entry at offset 0 (46 bytes + 8-byte filename = 54 bytes)
    fakeZipBomb.writeUInt32LE(0x02014b50, 0);
    fakeZipBomb.writeUInt32LE(100, 20); // compressed size = 100 bytes
    fakeZipBomb.writeUInt32LE(200 * 1024 * 1024, 24); // uncompressed size = 200 MB!
    fakeZipBomb.writeUInt16LE(8, 28); // filename len = 8
    fakeZipBomb.write('word.xml', 46, 'ascii');
    // End of Central Directory at offset 54 (22 bytes)
    fakeZipBomb.writeUInt32LE(0x06054b50, 54);
    fakeZipBomb.writeUInt16LE(1, 64); // 1 entry
    fakeZipBomb.writeUInt32LE(54, 66); // CD size
    fakeZipBomb.writeUInt32LE(0, 70); // CD offset

    const bombRes = await request(app)
      .post('/api/office-to-pdf')
      .attach('file', fakeZipBomb, 'bomb.docx');
    expect(bombRes.status).toBe(413);
    expect(bombRes.body.code).toBe('ARCHIVE_BOMB_DETECTED');

    // RFC 9116 security.txt & anonymous tool satisfaction telemetry
    const secTxt = await request(app).get('/.well-known/security.txt');
    expect(secTxt.status).toBe(200);
    expect(secTxt.text).toContain('Contact:');

    const fbRes = await request(app)
      .post('/api/feedback')
      .send({ tool: 'compress', rating: 'up' });
    expect(fbRes.status).toBe(204);
  }, 120000);
});
