import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { scanBuffer } from '../src/security/scan';

let server: net.Server | undefined;

async function startScanner(response: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write(response);
        socket.end();
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server?.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Scanner did not bind to a TCP port.'));
        return;
      }
      resolve(address.port);
    });
  });
}

afterEach(async () => {
  if (!server) return;
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
});

describe('Malware scanning', () => {
  it('accepts files ClamAV marks clean', async () => {
    const port = await startScanner('stream: OK\0');
    await expect(
      scanBuffer(Buffer.from('clean file'), { host: '127.0.0.1', port, timeoutMs: 2000 }),
    ).resolves.toBeUndefined();
  });

  it('rejects files ClamAV marks infected', async () => {
    const port = await startScanner('stream: Eicar-Test-Signature FOUND\0');
    await expect(
      scanBuffer(Buffer.from('malware'), { host: '127.0.0.1', port, timeoutMs: 2000 }),
    ).rejects.toMatchObject({ status: 422, code: 'MALWARE_DETECTED' });
  });

  it('fails closed when a configured scanner is unavailable', async () => {
    await expect(
      scanBuffer(Buffer.from('file'), { host: '127.0.0.1', port: 1, timeoutMs: 500 }),
    ).rejects.toMatchObject({ status: 503, code: 'SCAN_UNAVAILABLE' });
  });
});
