import { randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { getSubjectUsage, subjectKeyFor } from '../src/accounts/service';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { verifyOperations } from '../src/operations/ledger';
import { startInlineWorker } from '../src/pipeline';

describe('Directive 005 Replay Authorization & Accounting Guards', () => {
  beforeAll(() => {
    startInlineWorker();
  });

  it('replays a synchronous result at the monthly limit only with the anonymous operation token', async () => {
    // Failure condition detected: Anonymous IP neighbour replaying an idempotent sync request without
    // possessing X-Operation-Token, or a legitimate retry at the quota ceiling failing/double-charging.
    const app = createApp();
    app.set('trust proxy', 'loopback');
    const doc = await PDFDocument.create();
    doc.addPage([250, 400]);
    const pdf = Buffer.from(await doc.save());
    const key = randomUUID();
    const oldLimit = config.freeMonthlyJobQuota;
    const submit = (proof?: string) => {
      const req = request(app)
        .post('/api/rotate')
        .set('X-Forwarded-For', '192.0.2.21')
        .set('Idempotency-Key', key);
      if (proof) req.set('X-Operation-Token', proof);
      return req.field('degrees', '90').attach('file', pdf, 'synthetic.pdf');
    };
    try {
      config.freeMonthlyJobQuota = 1;
      const first = await submit();
      expect(first.status).toBe(200);
      const token = first.headers['x-operation-token'];
      expect(typeof token).toBe('string');
      expect((await submit()).status).toBe(403);
      expect((await submit('different-token')).status).toBe(403);
      const replay = await submit(token);
      expect(replay.status).toBe(200);
      expect(Buffer.isBuffer(first.body)).toBe(true);
      expect(replay.body).toEqual(first.body);
      const usage = await getSubjectUsage(subjectKeyFor(null, '192.0.2.21'));
      expect(usage?.jobs).toBe(1);
      expect(usage?.bytes).toBe(pdf.length);
    } finally {
      config.freeMonthlyJobQuota = oldLimit;
    }
  });

  it('requires original X-Job-Token on anonymous async replay and retains settled charge when a completed job is deleted', async () => {
    // Failure condition detected: Anonymous caller recovering another client's async ownerToken via
    // Idempotency-Key replay, or deleting a completed job refunding already-consumed monthly quota.
    const app = createApp();
    app.set('trust proxy', 'loopback');
    const doc = await PDFDocument.create();
    doc.addPage([250, 400]);
    const pdf = Buffer.from(await doc.save());
    const key = randomUUID();
    const ip = '192.0.2.55';
    const oldLimit = config.freeMonthlyJobQuota;

    const submitAsync = (jobToken?: string) => {
      const req = request(app)
        .post('/api/jobs')
        .set('X-Forwarded-For', ip)
        .set('Idempotency-Key', key);
      if (jobToken) req.set('X-Job-Token', jobToken);
      return req.field('tool', 'rotate').field('degrees', '90').attach('files', pdf, 'async.pdf');
    };

    try {
      config.freeMonthlyJobQuota = 1;
      const created = await submitAsync();
      expect(created.status).toBe(202);
      const jobId = created.body.job.id as string;
      const ownerToken = created.body.ownerToken as string;

      // Replay without token or with wrong token from same IP must fail with 403
      expect((await submitAsync()).status).toBe(403);
      expect((await submitAsync('forged-job-token')).status).toBe(403);

      // Authorized replay at quota ceiling returns same job without double-charging
      const replayed = await submitAsync(ownerToken);
      expect(replayed.status).toBe(202);
      expect(replayed.body.job.id).toBe(jobId);

      // Wait for completion, then delete and verify settled charge is retained
      for (let i = 0; i < 40; i += 1) {
        const poll = await request(app).get(`/api/jobs/${jobId}`).set('x-job-token', ownerToken);
        if (poll.body.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const del = await request(app).delete(`/api/jobs/${jobId}`).set('x-job-token', ownerToken);
      expect(del.status).toBe(204);

      const usage = await getSubjectUsage(subjectKeyFor(null, ip));
      expect(usage?.jobs).toBe(1);
      expect(usage?.bytes).toBe(pdf.length);
    } finally {
      config.freeMonthlyJobQuota = oldLimit;
    }
  });

  it('fails closed during startup verification when production or distributed queue mode lacks DATABASE_URL', async () => {
    // Failure condition detected: Production or multi-process Redis workers starting with process-local
    // in-memory quota accounting instead of the durable PostgreSQL ledger.
    const prevProd = config.isProduction;
    const prevInline = config.workerInline;
    const prevQueue = config.queueDriver;
    try {
      (config as { isProduction: boolean }).isProduction = true;
      await expect(verifyOperations()).rejects.toThrow(/DATABASE_URL/);

      (config as { isProduction: boolean }).isProduction = false;
      (config as { workerInline: boolean }).workerInline = false;
      await expect(verifyOperations()).rejects.toThrow(/DATABASE_URL/);

      (config as { workerInline: boolean }).workerInline = true;
      (config as { queueDriver: string }).queueDriver = 'redis';
      await expect(verifyOperations()).rejects.toThrow(/DATABASE_URL/);
    } finally {
      (config as { isProduction: boolean }).isProduction = prevProd;
      (config as { workerInline: boolean }).workerInline = prevInline;
      (config as { queueDriver: string }).queueDriver = prevQueue;
    }
  });
});
