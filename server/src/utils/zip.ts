import { PassThrough } from 'node:stream';
import yazl from 'yazl';
import type { OutputFile } from '../services/pdf.service';

export function zipFiles(files: OutputFile[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    const stream = new PassThrough();
    const chunks: Buffer[] = [];

    stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    zip.outputStream.on('error', reject);
    zip.outputStream.pipe(stream);
    files.forEach((file) => zip.addBuffer(file.data, file.name));
    zip.end();
  });
}
