import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { startInlineWorker } from '../src/pipeline';

const app = createApp();

async function makePdf(pageCount: number, name = 'sample.pdf'): Promise<{ buffer: Buffer; name: string }> {
  const document = await PDFDocument.create();
  for (let index = 0; index < pageCount; index += 1) {
    document.addPage([400, 600]);
  }
  return { buffer: Buffer.from(await document.save()), name };
}

function binaryParser(response: any, callback: (error: Error | null, body?: Buffer) => void) {
  const chunks: Buffer[] = [];
  response.on('data', (chunk: Buffer) => chunks.push(chunk));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForJob(id: string, token: string): Promise<any> {
  let status: any;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const response = await request(app).get(`/api/jobs/${id}`).set('x-job-token', token);
    expect(response.status).toBe(200);
    status = response.body;
    if (status.status === 'completed' || status.status === 'failed') return status;
    await delay(100);
  }
  return status;
}

describe('Async jobs API', () => {
  beforeAll(() => {
    startInlineWorker();
  });

  it('merges PDFs asynchronously and downloads the result', async () => {
    const first = await makePdf(2, 'first.pdf');
    const second = await makePdf(1, 'second.pdf');

    const created = await request(app)
      .post('/api/jobs')
      .field('tool', 'merge')
      .attach('files', first.buffer, first.name)
      .attach('files', second.buffer, second.name);

    expect(created.status).toBe(202);
    expect(created.body.job.id).toBeTruthy();
    expect(created.body.ownerToken).toBeTruthy();

    const { id } = created.body.job;
    const token = created.body.ownerToken as string;
    let status: any;

    for (let attempt = 0; attempt < 50; attempt += 1) {
      const response = await request(app).get(`/api/jobs/${id}`).set('x-job-token', token);
      expect(response.status).toBe(200);
      status = response.body;
      if (status.status === 'completed' || status.status === 'failed') break;
      await delay(100);
    }

    expect(status.status).toBe('completed');
    expect(status.output.name).toMatch(/\.pdf$/);

    const download = await request(app)
      .get(`/api/jobs/${id}/download`)
      .set('x-job-token', token)
      .buffer(true)
      .parse(binaryParser);

    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toContain('application/pdf');
    const merged = await PDFDocument.load(download.body);
    expect(merged.getPageCount()).toBe(3);
  });

  it('compresses asynchronously and returns size metadata', async () => {
    const image = await sharp({
      create: { width: 1800, height: 1200, channels: 3, background: { r: 12, g: 80, b: 160 } },
    })
      .jpeg({ quality: 95 })
      .toBuffer();
    const document = await PDFDocument.create();
    const page = document.addPage([600, 400]);
    page.drawImage(await document.embedJpg(image), { x: 0, y: 0, width: 600, height: 400 });

    const created = await request(app)
      .post('/api/jobs')
      .field('tool', 'compress')
      .field('level', 'strong')
      .attach('files', Buffer.from(await document.save()), 'scan.pdf');

    expect(created.status).toBe(202);
    const status = await waitForJob(created.body.job.id, created.body.ownerToken);
    expect(status.status).toBe('completed');

    const download = await request(app)
      .get(`/api/jobs/${created.body.job.id}/download`)
      .set('x-job-token', created.body.ownerToken)
      .buffer(true)
      .parse(binaryParser);

    expect(download.status).toBe(200);
    expect(download.headers['x-pdfly-original-size']).toBeDefined();
    expect(download.headers['x-pdfly-optimized']).toBeDefined();
  });

  it('does not expose a job without the owner token', async () => {
    const pdf = await makePdf(1);
    const created = await request(app)
      .post('/api/jobs')
      .field('tool', 'compress')
      .attach('files', pdf.buffer, pdf.name);

    expect(created.status).toBe(202);
    const response = await request(app).get(`/api/jobs/${created.body.job.id}`);
    expect(response.status).toBe(404);
  });

  it('rejects an unknown tool', async () => {
    const pdf = await makePdf(1);
    const response = await request(app)
      .post('/api/jobs')
      .field('tool', 'not-a-tool')
      .attach('files', pdf.buffer, pdf.name);

    expect(response.status).toBe(400);
  });

  it('runs new tools (watermark, page-numbers, pdf-to-images) through the async job pipeline', async () => {
    const pdf = await makePdf(2, 'async-doc.pdf');

    const wmJob = await request(app)
      .post('/api/jobs')
      .field('tool', 'watermark')
      .field('text', 'APPROVED')
      .field('position', 'tile')
      .attach('files', pdf.buffer, pdf.name);
    expect(wmJob.status).toBe(202);
    const wmStatus = await waitForJob(wmJob.body.job.id, wmJob.body.ownerToken);
    expect(wmStatus.status).toBe('completed');

    const imgJob = await request(app)
      .post('/api/jobs')
      .field('tool', 'pdf-to-images')
      .field('format', 'jpg')
      .field('dpi', '96')
      .attach('files', pdf.buffer, pdf.name);
    expect(imgJob.status).toBe(202);
    const imgStatus = await waitForJob(imgJob.body.job.id, imgJob.body.ownerToken);
    expect(imgStatus.status).toBe('completed');
    expect(imgStatus.output.mime).toBe('application/zip');

    // One-click Delete Now wipes output immediately and returns 404 thereafter
    const delRes = await request(app)
      .delete(`/api/jobs/${imgJob.body.job.id}`)
      .set('x-job-token', imgJob.body.ownerToken);
    expect(delRes.status).toBe(204);

    const afterDel = await request(app)
      .get(`/api/jobs/${imgJob.body.job.id}/download`)
      .set('x-job-token', imgJob.body.ownerToken);
    expect(afterDel.status).toBe(404);
  });
});
