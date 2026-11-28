import { AppError } from '../errors';

export function sanitizeFilename(name: string): string {
  const printable = [...name.normalize('NFKD')]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join('');
  const cleaned = printable.replace(/[\\/:*?"<>|]/g, '_').trim();
  return (cleaned || 'document').slice(0, 120);
}

export function baseName(name: string): string {
  return sanitizeFilename(name).replace(/\.[^.]+$/, '') || 'document';
}

export function hasSignature(buffer: Buffer, kind: 'pdf' | 'jpeg' | 'png' | 'webp'): boolean {
  const starts = (bytes: number[]) =>
    bytes.every((byte, index) => buffer[index] === byte);

  switch (kind) {
    case 'pdf':
      return starts([0x25, 0x50, 0x44, 0x46, 0x2d]);
    case 'jpeg':
      return starts([0xff, 0xd8, 0xff]);
    case 'png':
      return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'webp':
      return starts([0x52, 0x49, 0x46, 0x46]) && buffer.toString('ascii', 8, 12) === 'WEBP';
  }
}

export function isImage(buffer: Buffer): boolean {
  return hasSignature(buffer, 'jpeg') || hasSignature(buffer, 'png') || hasSignature(buffer, 'webp');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function requireFiles(files: unknown, minimum: number): Express.Multer.File[] {
  const list = Array.isArray(files) ? (files as Express.Multer.File[]) : [];
  if (list.length < minimum) {
    throw new AppError(
      minimum > 1 ? `Please select at least ${minimum} files.` : 'Please select a file.',
    );
  }
  return list;
}
