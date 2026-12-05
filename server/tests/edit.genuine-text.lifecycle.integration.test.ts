import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const mocks = vi.hoisted(() => {
  const state = {
    subject: { subjectType: 'anonymous', subjectKey: 'anon:lifecycle', planId: 'free', isAuthenticated: false },
  };
  return {
    state,
    requireProcessingAccess: vi.fn((req: any, _res: any, next: any) => { req.processingSubject = state.subject; next(); }),
    executeAuthorizedProcessing: vi.fn(async (req: any, opts: any) => {
      const execMod: any = await import('../src/execution/index.js'); const executeFile = execMod.executeFile;
      const result = await executeFile(opts.workloadType, opts.inputPath, req);
      return { result, replayed: false, operationId: 'op-lc', operationToken: 'tok-lc' };
    }),
  };
});

vi.mock('../src/middleware/access.js', async () => { const actual = await vi.importActual<any>('../src/middleware/access.js'); return { ...actual, requireProcessingAccess: mocks.requireProcessingAccess }; });
vi.mock('../src/services/authorizedProcessing.js', () => ({ executeAuthorizedProcessing: mocks.executeAuthorizedProcessing }));

import { editRouter } from '../src/routes/edit.routes.js';

function app() { const a = express(); a.use(express.json()); a.use('/api/edit', editRouter); a.use((err:any,_req:any,res:any,_next:any)=>{ res.status(err?.status || 500).json({ error: err?.message || 'error', code: err?.code }); }); return a; }
async function makePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([300,120]);
  p.drawText('$500', { x: 50, y: 70, size: 24, font, color: rgb(0,0,0) });
  p.drawText('TOTAL', { x: 50, y: 30, size: 12, font, color: rgb(0,0,0) });
  return Buffer.from(await doc.save());
}

describe('D010B.8 HTTP inspect->replace lifecycle', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.state.subject = { subjectType:'anonymous', subjectKey:'anon:lifecycle', planId:'free', isAuthenticated:false }; });

  it('inspect returns refs and apply uses them (lifecycle) + tampered ref rejected atomically', { timeout: 30000 }, async () => {
    const pdf = await makePdf();
    const inspect = await request(app()).post('/api/edit/inspect-text').attach('file', pdf, { filename:'a.pdf', contentType:'application/pdf' }).field('pageIndexes','[0]');
    expect(inspect.body.refs.length).toBeGreaterThan(0);
    const target = inspect.body.refs.find((r:any)=>r.originalText==='$500');
    expect(target).toBeTruthy();
    // genuine replacement apply
    const apply = await request(app()).post('/api/edit/apply').attach('file', pdf, { filename:'a.pdf', contentType:'application/pdf' })
      .field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'$750' }] }));
    expect(apply.status).toBe(200);
    expect(String(apply.headers['content-type']||'')).toContain('application/pdf');
    expect(apply.body.length).toBeGreaterThan(100);

    // tampered ref -> explicit rejection, no success artifact
    const forged = { ...target, originalEncodedHex: 'ff'.repeat(target.originalEncodedHex.length/2) };
    const bad = await request(app()).post('/api/edit/apply').attach('file', pdf, { filename:'a.pdf', contentType:'application/pdf' })
      .field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: forged, replacementText:'$750' }] }));
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(String(bad.headers['content-type']||'')).toContain('json');

    // atomic batch: one valid + one tampered in same request => whole request fails
    const mixed = await request(app()).post('/api/edit/apply').attach('file', pdf, { filename:'a.pdf', contentType:'application/pdf' })
      .field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[
        { sourceRef: target, replacementText:'$750' },
        { sourceRef: forged, replacementText:'$999' },
      ] }));
    expect(mixed.status).toBeGreaterThanOrEqual(400);
  });

  it('rejects malformed/oversized/unsafe input', async () => {
    const pdf = await makePdf();
    const badJson = await request(app()).post('/api/edit/apply').attach('file', pdf, { filename:'a.pdf', contentType:'application/pdf' }).field('operations', '{not json');
    expect(badJson.status).toBe(400);
    const missingFile = await request(app()).post('/api/edit/inspect-text').field('pageIndexes','[0]');
    expect(missingFile.status).toBe(400);

    const insp = await request(app()).post('/api/edit/inspect-text').attach('file', pdf, { filename:'a.pdf', contentType:'application/pdf' }).field('pageIndexes','[0]');
    const target = insp.body.refs.find((r:any)=>r.originalText==='$500');
    const oversized = await request(app()).post('/api/edit/apply').attach('file', pdf, { filename:'a.pdf', contentType:'application/pdf' })
      .field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'A'.repeat(600) }] }));
    expect(oversized.status).toBe(400);

    const badRef = await request(app()).post('/api/edit/apply').attach('file', pdf, { filename:'a.pdf', contentType:'application/pdf' })
      .field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: { ...target, pageIndex: -1 }, replacementText:'$750' }] }));
    expect(badRef.status).toBe(400);
  });
});
