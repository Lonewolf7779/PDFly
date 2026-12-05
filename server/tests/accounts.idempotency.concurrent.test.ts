import { describe, expect, it } from 'vitest';
import { executeWithIdempotency } from '../src/accounts/service.js';

describe('in-memory idempotency concurrency', () => {
  it('concurrent identical requests execute once and share result', async () => {
    let runs = 0;
    const run = async () => {
      runs += 1;
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, runs };
    };
    const [a,b,c] = await Promise.all([
      executeWithIdempotency({ subjectKey:'s', scope:'x', idempotencyKey:'k1', fingerprint:'fp1', run }),
      executeWithIdempotency({ subjectKey:'s', scope:'x', idempotencyKey:'k1', fingerprint:'fp1', run }),
      executeWithIdempotency({ subjectKey:'s', scope:'x', idempotencyKey:'k1', fingerprint:'fp1', run }),
    ]);
    expect(runs).toBe(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });

  it('conflicting payload rejects', async () => {
    let runs = 0;
    const p1 = executeWithIdempotency({ subjectKey:'s', scope:'x', idempotencyKey:'k2', fingerprint:'fp1', run: async () => { runs++; await new Promise(r=>setTimeout(r,20)); return 1; } });
    const p2 = executeWithIdempotency({ subjectKey:'s', scope:'x', idempotencyKey:'k2', fingerprint:'fp2', run: async () => { runs++; return 2; } });
    await expect(p2).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(p1).resolves.toBe(1);
    expect(runs).toBe(1);
  });

  it('failed operation does not poison key', async () => {
    let runs = 0;
    await expect(executeWithIdempotency({ subjectKey:'s', scope:'x', idempotencyKey:'k3', fingerprint:'fp1', run: async () => { runs++; throw new Error('boom'); } })).rejects.toThrow('boom');
    const v = await executeWithIdempotency({ subjectKey:'s', scope:'x', idempotencyKey:'k3', fingerprint:'fp1', run: async () => { runs++; return 'ok'; } });
    expect(v).toBe('ok');
    expect(runs).toBe(2);
  });
});
