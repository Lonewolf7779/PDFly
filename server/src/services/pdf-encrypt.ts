import { createHash, randomBytes } from 'node:crypto';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';

const PDF_PADDING = Buffer.from(
  '28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a',
  'hex',
);

function md5(data: Uint8Array): Buffer {
  return createHash('md5').update(data).digest();
}

function rc4(key: Uint8Array, data: Uint8Array): Buffer {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  const out = Buffer.allocUnsafe(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k += 1) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
    out[k] = data[k] ^ s[(s[i] + s[j]) & 0xff];
  }
  return out;
}

function padPassword(password: string): Buffer {
  const raw = Buffer.from(password, 'latin1').subarray(0, 32);
  if (raw.length === 32) return raw;
  return Buffer.concat([raw, PDF_PADDING.subarray(0, 32 - raw.length)]);
}

function xorKey(key: Uint8Array, iter: number): Uint8Array {
  const out = new Uint8Array(key.length);
  for (let i = 0; i < key.length; i += 1) out[i] = key[i] ^ iter;
  return out;
}

function computeOwnerValue(userPw: string, ownerPw: string): Buffer {
  let digest = md5(padPassword(ownerPw || userPw));
  for (let i = 0; i < 50; i += 1) digest = md5(digest);
  const rc4Key = digest.subarray(0, 16);

  let encrypted: Buffer = padPassword(userPw);
  for (let i = 0; i < 20; i += 1) {
    encrypted = rc4(xorKey(rc4Key, i), encrypted);
  }
  return encrypted;
}

function computeFileEncryptionKey(
  userPw: string,
  ownerValue: Buffer,
  permissions: number,
  fileId: Buffer,
): Buffer {
  const permBuf = Buffer.alloc(4);
  permBuf.writeInt32LE(permissions, 0);
  let digest = md5(Buffer.concat([padPassword(userPw), ownerValue, permBuf, fileId]));
  for (let i = 0; i < 50; i += 1) {
    digest = md5(digest.subarray(0, 16));
  }
  return digest.subarray(0, 16);
}

function computeUserValue(fileKey: Buffer, fileId: Buffer): Buffer {
  let acc = md5(Buffer.concat([PDF_PADDING, fileId]));
  for (let i = 0; i < 20; i += 1) {
    acc = rc4(xorKey(fileKey, i), acc);
  }
  return Buffer.concat([acc, PDF_PADDING.subarray(0, 16)]);
}

function objectKey(fileKey: Buffer, objectNumber: number, generationNumber: number): Buffer {
  const extra = Buffer.from([
    objectNumber & 0xff,
    (objectNumber >> 8) & 0xff,
    (objectNumber >> 16) & 0xff,
    generationNumber & 0xff,
    (generationNumber >> 8) & 0xff,
  ]);
  return md5(Buffer.concat([fileKey, extra])).subarray(0, 16);
}

function decodeHexStringBytes(hexStr: PDFHexString): Buffer {
  const clean = hexStr.asString().replace(/^<|>$|\s+/g, '');
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  return Buffer.from(padded, 'hex');
}

function encryptDirectValue(value: unknown, key: Buffer): unknown {
  if (value instanceof PDFRef) return value;
  if (value instanceof PDFString) {
    const raw = Buffer.from(value.asBytes());
    return PDFHexString.of(rc4(key, raw).toString('hex'));
  }
  if (value instanceof PDFHexString) {
    const raw = decodeHexStringBytes(value);
    return PDFHexString.of(rc4(key, raw).toString('hex'));
  }
  if (value instanceof PDFArray) {
    for (let i = 0; i < value.size(); i += 1) {
      const item = value.get(i);
      const replaced = encryptDirectValue(item, key);
      if (replaced !== item) value.set(i, replaced as never);
    }
    return value;
  }
  if (value instanceof PDFDict) {
    for (const [dictKey, dictVal] of value.entries()) {
      const replaced = encryptDirectValue(dictVal, key);
      if (replaced !== dictVal) value.set(dictKey, replaced as never);
    }
    return value;
  }
  return value;
}

export async function encryptPdfDocument(
  sourceBuffer: Buffer,
  options: {
    userPassword: string;
    ownerPassword?: string;
    allowPrinting?: boolean;
    allowCopying?: boolean;
    allowModifying?: boolean;
  },
): Promise<Buffer> {
  // Re-save cleanly first so all streams are normalized into PDFRawStream objects
  const source = await PDFDocument.load(sourceBuffer);
  const cleanBytes = await source.save({ useObjectStreams: false });
  const document = await PDFDocument.load(cleanBytes);
  const context = document.context;

  // PDF Revision 3 permission bitmask (bits 1-2 = 0, bits 7-8 = 1, bits 13-32 = 1)
  let permissions = -3904; // 0xfffff0c0 base (all restricted)
  if (options.allowPrinting !== false) permissions |= (1 << 2) | (1 << 11); // print + high-res print
  if (options.allowModifying) permissions |= (1 << 3) | (1 << 5) | (1 << 10);
  if (options.allowCopying !== false) permissions |= (1 << 4) | (1 << 9);
  permissions |= (1 << 8); // allow form fill

  const fileId = randomBytes(16);
  const fileIdHex = fileId.toString('hex');
  const ownerVal = computeOwnerValue(options.userPassword, options.ownerPassword || options.userPassword);
  const fileKey = computeFileEncryptionKey(options.userPassword, ownerVal, permissions, fileId);
  const userVal = computeUserValue(fileKey, fileId);

  for (const [ref, obj] of context.enumerateIndirectObjects()) {
    const key = objectKey(fileKey, ref.objectNumber, ref.generationNumber);
    if (obj instanceof PDFRawStream) {
      encryptDirectValue(obj.dict, key);
      (obj as unknown as { contents: Uint8Array }).contents = rc4(key, obj.contents);
    } else if (obj instanceof PDFStream) {
      encryptDirectValue(obj.dict, key);
    } else {
      encryptDirectValue(obj, key);
    }
  }

  const encryptDict = context.obj({
    Filter: PDFName.of('Standard'),
    V: PDFNumber.of(2),
    R: PDFNumber.of(3),
    Length: PDFNumber.of(128),
    P: PDFNumber.of(permissions),
    O: PDFHexString.of(ownerVal.toString('hex')),
    U: PDFHexString.of(userVal.toString('hex')),
  });
  const encryptRef = context.register(encryptDict);

  context.trailerInfo.Encrypt = encryptRef;
  context.trailerInfo.ID = context.obj([
    PDFHexString.of(fileIdHex),
    PDFHexString.of(fileIdHex),
  ]);

  return Buffer.from(await document.save({ useObjectStreams: false }));
}
