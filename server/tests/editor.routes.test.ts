import { PDFDocument, StandardFonts } from 'pdf-lib';
import request from 'supertest';
import { createApp } from '../src/app';
import type { Annotation, PageSpec } from '../src/services/editor.service';

const app = createApp();

async function makePdf(pageCount = 2): Promise<Buffer> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (let index = 0; index < pageCount; index += 1) {
    const page = document.addPage([400, 300]);
    page.drawText(`Original page ${index + 1}`, { x: 30, y: 250, size: 18, font });
  }
  return Buffer.from(await document.save());
}

describe('PDF editor API', () => {
  it('renders PDF pages as images', async () => {
    const pdf = await makePdf(2);
    const response = await request(app)
      .post('/api/edit/render')
      .field('dpi', '90')
      .attach('file', pdf, 'doc.pdf');

    expect(response.status).toBe(200);
    expect(response.body.pageCount).toBe(2);
    expect(response.body.pages[0].image).toMatch(/^data:image\/png;base64,/);
    expect(response.body.pages[0].width).toBeGreaterThan(0);
    expect(response.body.pages[0].pageWidthPt).toBe(400);
  });

  it('renders a cropped region', async () => {
    const pdf = await makePdf(1);
    const pages: PageSpec[] = [{ id: 'p0', source: 0, crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 } }];
    const response = await request(app)
      .post('/api/edit/render')
      .field('pages', JSON.stringify(pages))
      .attach('file', pdf, 'doc.pdf');

    expect(response.status).toBe(200);
    expect(response.body.pages[0].width).toBeLessThan(400);
    expect(response.body.pages[0].pageWidthPt).toBeCloseTo(200, 1);
  });

  it('applies page reordering, duplication and blank pages', async () => {
    const pdf = await makePdf(2);
    const pages: PageSpec[] = [
      { id: 'p1', source: 1 },
      { id: 'p0', source: 0 },
      { id: 'p0b', source: 0 },
      { id: 'blank', source: null, width: 300, height: 500 },
    ];
    const response = await request(app)
      .post('/api/edit/apply')
      .field('operations', JSON.stringify({ pages }))
      .attach('file', pdf, 'doc.pdf');

    expect(response.status).toBe(200);
    const result = await PDFDocument.load(response.body);
    expect(result.getPageCount()).toBe(4);
    expect(result.getPage(3).getSize().width).toBeCloseTo(300, 0);
  });

  it('draws annotations and form values onto the output', async () => {
    const pdf = await makePdf(1);
    const annotations: Annotation[] = [
      { type: 'text', pageId: 'p0', x: 0.1, y: 0.2, text: 'Edited text', color: '#e11d48', fontSize: 14, font: 'helvetica' },
      { type: 'highlight', pageId: 'p0', x: 0.1, y: 0.3, width: 0.5, height: 0.1, color: '#facc15' },
      { type: 'rect', pageId: 'p0', x: 0.1, y: 0.5, width: 0.3, height: 0.2, color: '#2563eb', widthPt: 2 },
      { type: 'arrow', pageId: 'p0', x1: 0.1, y1: 0.8, x2: 0.6, y2: 0.7, color: '#16a34a', widthPt: 2 },
      { type: 'pen', pageId: 'p0', points: [{ x: 0.2, y: 0.6 }, { x: 0.3, y: 0.65 }, { x: 0.4, y: 0.6 }], color: '#000000', widthPt: 2 },
      { type: 'field', pageId: 'p0', x: 0.1, y: 0.4, width: 0.4, height: 0.08, value: 'Filled value', color: '#111827', fontSize: 12 },
    ];
    const response = await request(app)
      .post('/api/edit/apply')
      .field('operations', JSON.stringify({ pages: [{ id: 'p0', source: 0 }], annotations }))
      .attach('file', pdf, 'doc.pdf');

    expect(response.status).toBe(200);
    const result = await PDFDocument.load(response.body);
    expect(result.getPageCount()).toBe(1);
  });

  it('rejects invalid operations JSON', async () => {
    const pdf = await makePdf(1);
    const response = await request(app)
      .post('/api/edit/apply')
      .field('operations', 'not-json')
      .attach('file', pdf, 'doc.pdf');
    expect(response.status).toBe(400);
  });
});
