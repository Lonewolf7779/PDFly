import { randomUUID } from 'node:crypto';
import { serialize, deserialize } from 'node:v8';
import { AppError } from '../errors';
import { storage } from '../storage';
import { finish, ownerToken, reserve } from './ledger';

const maxReplayBytes = 16 * 1024 * 1024;
export async function saveReplay<T>(id: string, result: T): Promise<string | undefined> {
  // File results can be rejected for replay before making a second copy of the payload.
  const file = (result as { output?: { data?: Buffer } } | undefined)?.output?.data;
  if (file && file.byteLength > maxReplayBytes) return undefined;
  const data = serialize(result);
  if (data.length > maxReplayBytes) return undefined;
  const key = `replay/${id}/response.bin`;
  await storage.put(key, data, 'application/octet-stream');
  return key;
}
export async function loadReplay<T>(key: string | undefined): Promise<T> {
  if (!key) throw new AppError('Response unavailable for replay.', 409, 'REPLAY_UNAVAILABLE');
  return deserialize(await storage.getBuffer(key)) as T;
}

export async function runDurableSync<T>(input: {
  subject: string; scope: string; key?: string; fingerprint: string; bytes: number; replayProof?: string;
  setToken: (token: string) => void; run: () => Promise<T>;
}): Promise<T> {
  const { op, created } = await reserve({ ...input, id: randomUUID(), kind: 'sync', payload: {} });
  if (input.key) input.setToken(ownerToken(op.id));
  if (!created) {
    if (op.state === 'completed') return loadReplay<T>(op.payload.replayKey);
    throw new AppError(op.state === 'processing' ? 'Operation is in progress.' : 'Operation previously failed.', 409,
      op.state === 'processing' ? 'OPERATION_IN_PROGRESS' : 'OPERATION_FAILED');
  }
  let publishing = false;
  try {
    const result = await input.run();
    const replayKey = input.key ? await saveReplay(op.id, result) : undefined;
    publishing = true;
    if (!await finish(op, 'completed', { replayKey })) throw new AppError('Operation lease expired.', 409, 'LEASE_EXPIRED');
    return result;
  } catch (err) {
    if (!publishing) await finish(op, 'failed', {});
    throw err;
  }
}
