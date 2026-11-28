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
});
