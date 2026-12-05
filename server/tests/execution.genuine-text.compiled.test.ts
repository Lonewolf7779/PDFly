import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

async function makePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 120]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('$500', { x: 50, y: 70, size: 24, font, color: rgb(0, 0, 0) });
  page.drawText('TOTAL', { x: 50, y: 30, size: 12, font, color: rgb(0, 0, 0) });
  return Buffer.from(await doc.save());
}

describe('D010B.4 compiled worker genuine-text path', () => {
  let mod: any;
  let supervisor: any;
  let sandboxRoot = '';

  beforeAll(async () => {
    sandboxRoot = await mkdtemp(path.join(tmpdir(), 'pdfly-d010b4-'));
    const cwd = process.cwd();
    const root = cwd.toLowerCase().endsWith(path.sep + 'server') ? path.resolve(cwd, '..') : cwd;
    const built = path.join(root, 'server', 'dist', 'execution', 'index.js');
    const builtWorker = path.join(root, 'server', 'dist', 'execution', 'childWorker.js');
    expect(existsSync(built)).toBe(true);
    expect(existsSync(builtWorker)).toBe(true);
    mod = await import(pathToFileURL(built).href);
    // Use compiled supervisor class so fork() resolves compiled childWorker.js next to dist supervisor.
    supervisor = new mod.ExecutionSupervisor(2, 10, sandboxRoot, 512, 50);
  });

  afterAll(async () => {
    try { await supervisor?.close?.(); } catch {}
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  it('uses compiled JS worker for cold inspect + replacement and cleans up work dirs', { timeout: 120000 }, async () => {
    const pdf = await makePdf();
    const inspectStart = Date.now();
    const inspectRes = await supervisor.execute({
      subjectKey: 'test:d010b4',
      operation: 'edit-inspect-text',
      files: [{ originalname: 'doc.pdf', mimetype: 'application/pdf', buffer: pdf }],
      options: { pageIndexes: [0], maxRefs: 10 },
      timeoutMs: 30_000,
    });
    const inspectMs = Date.now() - inspectStart;
    expect(inspectRes.kind).toBe('json');
    expect(inspectRes.durationMs).toBeGreaterThanOrEqual(0);
    expect(inspectMs).toBeGreaterThanOrEqual(0);
    const inspection = inspectRes.data;
    expect(inspection.contractVersion).toBe(1);
    expect(inspection.inspectedPageIndexes).toEqual([0]);
    expect(inspection.truncated).toBe(false);
    expect(inspection.refs.length).toBeGreaterThan(0);

    const target = inspection.refs.find((r: any) => r.originalText === '$500');
    expect(target).toBeTruthy();
    const applyStart = Date.now();
    const applyRes = await supervisor.execute({
      subjectKey: 'test:d010b4',
      operation: 'edit-apply',
      files: [{ originalname: 'doc.pdf', mimetype: 'application/pdf', buffer: pdf }],
      options: { operations: { pages: [{ id: 'p1', source: 0 }], annotations: [], genuineTextReplacements: [{ sourceRef: target, replacementText: '$750' }] } },
      timeoutMs: 30_000,
    });
    const applyMs = Date.now() - applyStart;
    expect(applyRes.kind).toBe('file');
    const out = Buffer.from(applyRes.output.data);
    expect(out.subarray(0, 4).toString('latin1')).toBe('%PDF');
    const reparsed = await PDFDocument.load(out);
    expect(reparsed.getPageCount()).toBe(1);

    const entries = existsSync(sandboxRoot) ? readdirSync(sandboxRoot) : [];
    expect(entries.filter((e: string) => e.startsWith('job-'))).toEqual([]);

    console.log(JSON.stringify({ inspectMs, inspectWorkerMs: inspectRes.durationMs, applyMs, applyWorkerMs: applyRes.durationMs }));
  });

  it('handles controlled failure then succeeds and supports cancellation', { timeout: 120000 }, async () => {
    const pdf = await makePdf();

    await expect(supervisor.execute({
      subjectKey: 'test:d010b4',
      operation: '__test-hang',
      files: [],
      options: {},
      timeoutMs: 500,
    })).rejects.toMatchObject({ code: 'JOB_TIMEOUT' });

    const ok = await supervisor.execute({
      subjectKey: 'test:d010b4',
      operation: 'edit-inspect-text',
      files: [{ originalname: 'doc.pdf', mimetype: 'application/pdf', buffer: pdf }],
      options: { pageIndexes: [0], maxRefs: 1 },
      timeoutMs: 30_000,
    });
    expect(ok.kind).toBe('json');
    expect((ok as any).data.refs.length).toBe(1);

    const ac = new AbortController();
    const p = supervisor.execute({
      subjectKey: 'test:d010b4',
      operation: '__test-hang',
      files: [],
      options: {},
      timeoutMs: 30_000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 100);
    await expect(p).rejects.toMatchObject({ code: 'JOB_CANCELLED' });

    const entries = existsSync(sandboxRoot) ? readdirSync(sandboxRoot) : [];
    expect(entries.filter((e: string) => e.startsWith('job-'))).toEqual([]);
  });
});
