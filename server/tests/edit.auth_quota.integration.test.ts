import { randomUUID } from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSubjectUsage, subjectKeyFor } from '../src/accounts/service';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { documentExecutionService } from '../src/execution';
import { startInlineWorker } from '../src/pipeline';

const app = createApp();
app.set('trust proxy', 'loopback');

async function makePdf(text = '$500'): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 120]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText(text, { x: 50, y: 70, size: 24, font, color: rgb(0,0,0) });
  page.drawText('TOTAL', { x: 50, y: 30, size: 12, font, color: rgb(0,0,0) });
  return Buffer.from(await doc.save());
}

async function register(label: string) {
  const email = `d010b5-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const res = await request(app).post('/api/auth/register').send({ email, password: 'SynthUserPass!2026' });
  expect(res.status).toBe(201);
  return { token: res.body.token as string, userId: res.body.user.id as string };
}

async function inspectText(pdf: Buffer, opts?: { token?: string; ip?: string; key?: string }) {
  let req = request(app).post('/api/edit/inspect-text');
  if (opts?.token) req = req.set('Authorization', `Bearer ${opts.token}`);
  if (opts?.ip) req = req.set('X-Forwarded-For', opts.ip);
  if (opts?.key) req = req.set('Idempotency-Key', opts.key);
  return req.attach('file', pdf, 'doc.pdf').field('maxRefs', '10').field('pageIndexes', JSON.stringify([0]));
}

describe('D010B.5 auth/quota/idempotency for genuine text edit paths', () => {
  const origRequireAuth = config.requireAuthForJobs;
  const origJobQuota = config.freeMonthlyJobQuota;
  const origBytesQuota = config.freeMonthlyBytesQuota;

  beforeAll(() => { startInlineWorker(); });
  afterEach(() => {
    (config as any).requireAuthForJobs = origRequireAuth;
    (config as any).freeMonthlyJobQuota = origJobQuota;
    (config as any).freeMonthlyBytesQuota = origBytesQuota;
    vi.restoreAllMocks();
  });

  it('enforces auth policy and rejects unauthorized before worker dispatch', async () => {
    (config as any).requireAuthForJobs = true;
    const pdf = await makePdf();
    const inspectSpy = vi.spyOn(documentExecutionService, 'executeEditInspectText');
    const fileSpy = vi.spyOn(documentExecutionService, 'executeFile');

    const insp = await inspectText(pdf);
    const apply = await request(app).post('/api/edit/apply').attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({ pages:[{id:'p1',source:0}] }));
    expect(insp.status).toBe(401);
    expect(apply.status).toBe(401);
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(fileSpy).not.toHaveBeenCalled();

    const user = await register('auth-ok');
    const insp2 = await inspectText(pdf, { token: user.token });
    expect(insp2.status).toBe(200);
    expect(inspectSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces quota for inspect and apply (anonymous subject)', async () => {
    (config as any).requireAuthForJobs = false;
    (config as any).freeMonthlyJobQuota = 1;
    const pdf = await makePdf();
    const ip = '203.0.113.91';
    const first = await request(app).post('/api/edit/inspect-text').set('X-Forwarded-For', ip).attach('file', pdf, 'doc.pdf');
    expect(first.status).toBe(200);
    const second = await request(app).post('/api/edit/apply').set('X-Forwarded-For', ip).attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({ pages:[{id:'p1',source:0}] }));
    expect(second.status).toBe(429);
    expect(second.body.code).toBe('QUOTA_EXCEEDED');
    const usage = await getSubjectUsage(subjectKeyFor(null, ip));
    expect(usage?.jobs).toBe(1);
  });

  it('successful inspect+apply charge quota; failed apply releases reservation', async () => {
    (config as any).requireAuthForJobs = false;
    (config as any).freeMonthlyJobQuota = 10;
    const ip = '203.0.113.92';
    const pdf = await makePdf();
    const before = await getSubjectUsage(subjectKeyFor(null, ip));
    const beforeJobs = before?.jobs ?? 0;

    const insp = await request(app).post('/api/edit/inspect-text').set('X-Forwarded-For', ip).attach('file', pdf, 'doc.pdf');
    expect(insp.status).toBe(200);
    const afterInspect = await getSubjectUsage(subjectKeyFor(null, ip));
    expect(afterInspect?.jobs).toBe(beforeJobs + 1);

    const bad = await request(app).post('/api/edit/apply').set('X-Forwarded-For', ip).attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({
      pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: { version:1, documentFingerprint:'00'.repeat(32), pageIndex:0, pageRefTag:'1 0 R', streamRefTag:'2 0 R', streamIndex:0, operatorIndex:0, operatorTokenStart:0, operatorTokenEnd:1, stringTokenStart:0, stringTokenEnd:1, originalEncodedHex:'24', originalText:'$500', fontResourceName:'F1', fontSize:12, textState:{tc:0,tw:0,tz:100,ts:0} }, replacementText:'$750' }]
    }));
    expect(bad.status).toBeGreaterThanOrEqual(400);
    const afterBad = await getSubjectUsage(subjectKeyFor(null, ip));
    expect(afterBad?.jobs).toBe(beforeJobs + 1); // failed/rejected apply should not charge extra settled job

    const insp2 = await inspectText(pdf);
    expect(insp2.status).toBe(200);
    const target = insp2.body.refs.find((r:any)=>r.originalText==='$500');
    const ok = await request(app).post('/api/edit/apply').set('X-Forwarded-For', ip).attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({
      pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'$750' }]
    }));
    expect(ok.status).toBe(200);
    const afterOk = await getSubjectUsage(subjectKeyFor(null, ip));
    expect(afterOk?.jobs).toBe(beforeJobs + 2);
  });

  it('idempotent apply replay does not double dispatch or double charge; conflict rejects', async () => {
    (config as any).requireAuthForJobs = false;
    (config as any).freeMonthlyJobQuota = 10;
    const ip = '203.0.113.93';
    const pdf = await makePdf();
    const insp = await request(app).post('/api/edit/inspect-text').set('X-Forwarded-For', ip).attach('file', pdf, 'doc.pdf');
    const target = insp.body.refs.find((r:any)=>r.originalText==='$500');
    const key = randomUUID();
    const spy = vi.spyOn(documentExecutionService, 'executeFile');
    const before = (await getSubjectUsage(subjectKeyFor(null, ip)))?.jobs ?? 0;

    const r1 = await request(app).post('/api/edit/apply').set('X-Forwarded-For', ip).set('Idempotency-Key', key).attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'$750' }] }));
    expect(r1.status).toBe(200);
    const token = String(r1.headers['x-operation-token'] || '');
    expect(token).toBeTruthy();

    const r2 = await request(app).post('/api/edit/apply').set('X-Forwarded-For', ip).set('Idempotency-Key', key).set('X-Operation-Token', token).attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'$750' }] }));
    expect(r2.status).toBe(200);
    expect(r2.body).toEqual(r1.body);
    expect(spy).toHaveBeenCalledTimes(1); // replay did not re-dispatch
    const after = (await getSubjectUsage(subjectKeyFor(null, ip)))?.jobs ?? 0;
    expect(after).toBe(before + 1);

    // Same key, different payload => conflict
    const conflict = await request(app).post('/api/edit/apply').set('X-Forwarded-For', ip).set('Idempotency-Key', key).set('X-Operation-Token', token).attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'$751' }] }));
    expect(conflict.status).toBe(409);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('isolates subjects and prevents anonymous replay without original token', async () => {
    (config as any).requireAuthForJobs = false;
    (config as any).freeMonthlyJobQuota = 10;
    const pdf = await makePdf();
    const insp = await request(app).post('/api/edit/inspect-text').set('X-Forwarded-For', '203.0.113.94').attach('file', pdf, 'doc.pdf');
    const target = insp.body.refs.find((r:any)=>r.originalText==='$500');
    const key = randomUUID();
    const r1 = await request(app).post('/api/edit/apply').set('X-Forwarded-For', '203.0.113.94').set('Idempotency-Key', key).attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'$750' }] }));
    expect(r1.status).toBe(200);
    const token = String(r1.headers['x-operation-token'] || '');

    // Same subject, missing/wrong token => rejected (existing anonymous replay policy)
    const sameIpNoToken = await request(app).post('/api/edit/apply').set('X-Forwarded-For', '203.0.113.94').set('Idempotency-Key', key).attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'$750' }] }));
    expect(sameIpNoToken.status).toBe(403);

    // Different subject + same idempotency key = independent operation (not a replay of original subject)
    const beforeOther = (await getSubjectUsage(subjectKeyFor(null, '203.0.113.95')))?.jobs ?? 0;
    const otherIp = await request(app).post('/api/edit/apply').set('X-Forwarded-For', '203.0.113.95').set('Idempotency-Key', key).attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'$750' }] }));
    expect(otherIp.status).toBe(200);
    const afterOther = (await getSubjectUsage(subjectKeyFor(null, '203.0.113.95')))?.jobs ?? 0;
    expect(afterOther).toBe(beforeOther + 1);

    const sameIpWithToken = await request(app).post('/api/edit/apply').set('X-Forwarded-For', '203.0.113.94').set('Idempotency-Key', key).set('X-Operation-Token', token).attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'$750' }] }));
    expect(sameIpWithToken.status).toBe(200);

    // Authenticated user isolation
    const u1 = await register('iso1');
    const u2 = await register('iso2');
    const i1 = await request(app).post('/api/edit/inspect-text').set('Authorization', `Bearer ${u1.token}`).attach('file', pdf, 'doc.pdf');
    const i2 = await request(app).post('/api/edit/inspect-text').set('Authorization', `Bearer ${u2.token}`).attach('file', pdf, 'doc.pdf');
    expect(i1.status).toBe(200);
    expect(i2.status).toBe(200);
    const u1Usage = await getSubjectUsage(subjectKeyFor({ id: u1.userId } as any, undefined));
    const u2Usage = await getSubjectUsage(subjectKeyFor({ id: u2.userId } as any, undefined));
    expect(u1Usage?.jobs).toBe(1);
    expect(u2Usage?.jobs).toBe(1);
  });

  it('concurrent duplicate idempotent apply does not double-charge (dispatch may race before cache)', async () => {
    (config as any).requireAuthForJobs = false;
    (config as any).freeMonthlyJobQuota = 10;
    const ip = '203.0.113.96';
    const pdf = await makePdf();
    const insp = await request(app).post('/api/edit/inspect-text').set('X-Forwarded-For', ip).attach('file', pdf, 'doc.pdf');
    const target = insp.body.refs.find((r:any)=>r.originalText==='$500');
    const key = randomUUID();
    const before = (await getSubjectUsage(subjectKeyFor(null, ip)))?.jobs ?? 0;

    const mk = () => request(app).post('/api/edit/apply').set('X-Forwarded-For', ip).set('Idempotency-Key', key)
      .attach('file', pdf, 'doc.pdf').field('operations', JSON.stringify({ pages:[{id:'p1',source:0}], annotations:[], genuineTextReplacements:[{ sourceRef: target, replacementText:'$750' }] }));
        const [a,b] = await Promise.all([mk(), mk()]);
    // Same-process in-memory idempotency shares one in-flight execution (no double dispatch/charge).
    // Anonymous replay path still requires original operation token; a concurrent caller without token may get 403.
    const statuses = [a.status,b.status].sort();
    expect(statuses).toEqual([200,403]);
    const ok = a.status === 200 ? a : b;
    expect(ok.headers['x-operation-token']).toBeTruthy();
    const after = (await getSubjectUsage(subjectKeyFor(null, ip)))?.jobs ?? 0;
    expect(after - before).toBe(1);
  });
});
