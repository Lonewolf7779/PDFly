import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRawStream,
  PDFRef,
  PDFStream,
  type PDFPage,
} from 'pdf-lib';
import { Encodings, Font, FontNames } from '@pdf-lib/standard-fonts';

export type TextReplacementErrorCode =
  | 'UNSUPPORTED_PDF'
  | 'UNSUPPORTED_FONT'
  | 'UNSUPPORTED_ENCODING'
  | 'GLYPH_MISSING'
  | 'UNSAFE_LAYOUT'
  | 'SOURCE_REF_INVALID'
  | 'SOURCE_REF_STALE'
  | 'AMBIGUOUS_MATCH'
  | 'MALFORMED_CONTENT_STREAM'
  | 'RESOURCE_LIMIT'
  | 'UNSUPPORTED_OPERATOR';

export class TextReplacementError extends Error {
  readonly code: TextReplacementErrorCode;
  readonly status: number;

  constructor(code: TextReplacementErrorCode, message: string, status = 422) {
    super(message);
    this.name = 'TextReplacementError';
    this.code = code;
    this.status = status;
  }
}

export type TextReplacementLimits = {
  maxInputDocumentBytes: number;
  maxPages: number;
  maxIndirectObjects: number;
  maxContentStreamsPerPage: number;
  maxContentStreamsPerDocument: number;
  maxDecodedStreamBytes: number;
  maxTotalDecodedStreamBytes: number;
  maxTokensPerStream: number;
  maxOperatorsPerStream: number;
  maxStringBytes: number;
  maxNameBytes: number;
  maxOperatorBytes: number;
  maxNestingDepth: number;
  maxReplacementTextLength: number;
  maxReplacementCommands: number;
  maxExecutionMs: number;
};

export const DEFAULT_TEXT_REPLACEMENT_LIMITS: Readonly<TextReplacementLimits> = Object.freeze({
  maxInputDocumentBytes: 50 * 1024 * 1024, // 50 MB raw input PDF ceiling
  maxPages: 300,
  maxIndirectObjects: 50_000,
  maxContentStreamsPerPage: 32,
  maxContentStreamsPerDocument: 256,
  maxDecodedStreamBytes: 2 * 1024 * 1024, // 2 MB per decoded content stream
  maxTotalDecodedStreamBytes: 16 * 1024 * 1024, // 16 MB aggregate decoded streams per document
  maxTokensPerStream: 250_000,
  maxOperatorsPerStream: 100_000,
  maxStringBytes: 16_384,
  maxNameBytes: 256,
  maxOperatorBytes: 64,
  maxNestingDepth: 32,
  maxReplacementTextLength: 512,
  maxReplacementCommands: 50,
  maxExecutionMs: 5_000,
});

export type TextReplacementOptions = {
  limits?: Partial<TextReplacementLimits>;
  deadlineEpochMs?: number;
  pageIndexes?: number[];
  maxRefs?: number;
};

type SupportedEncodingName = 'WinAnsi' | 'Symbol' | 'ZapfDingbats';

type AfmFontInstance = ReturnType<typeof Font.load>;

type FontInfo = {
  resourceName: string;
  fontRefTag: string;
  baseFont: string;
  encoding: SupportedEncodingName;
  encodingObj: (typeof Encodings)[SupportedEncodingName];
  reverseEncoding: Map<number, number>;
  afmFont: AfmFontInstance;
};

export type Token =
  | { type: 'number'; value: number; raw: string; start: number; end: number }
  | { type: 'name'; value: string; raw: string; start: number; end: number }
  | { type: 'literal'; value: Uint8Array; raw: string; start: number; end: number }
  | { type: 'hex'; value: Uint8Array; raw: string; start: number; end: number }
  | { type: 'keyword'; value: 'true' | 'false' | 'null'; raw: string; start: number; end: number }
  | { type: 'operator'; value: string; raw: string; start: number; end: number }
  | { type: 'arrayStart' | 'arrayEnd' | 'dictStart' | 'dictEnd'; raw: string; start: number; end: number };

type Matrix6 = [number, number, number, number, number, number];

type GraphicsState = {
  ctm: Matrix6;
  hasActiveClip: boolean;
  fontResourceName?: string;
  fontSize?: number;
  tc: number;
  tw: number;
  tz: number;
  tl: number;
  ts: number;
  tr: number;
};

type TextStateSnapshot = {
  tc: number;
  tw: number;
  tz: number;
  ts: number;
};

type TjOccurrence = {
  pageIndex: number;
  pageRefTag: string;
  streamRefTag: string;
  streamIndex: number;
  operatorIndex: number;
  operatorTokenStart: number;
  operatorTokenEnd: number;
  stringTokenStart: number;
  stringTokenEnd: number;
  stringTokenKind: 'literal' | 'hex';
  originalBytes: Uint8Array;
  originalText: string;
  fontResourceName: string;
  fontRefTag: string;
  fontSize: number;
  textState: TextStateSnapshot;
};

export type TextReplacementSourceRef = {
  version: 1;
  documentFingerprint: string;
  pageIndex: number;
  pageRefTag: string;
  streamRefTag: string;
  streamIndex: number;
  operatorIndex: number;
  operatorTokenStart: number;
  operatorTokenEnd: number;
  stringTokenStart: number;
  stringTokenEnd: number;
  originalEncodedHex: string;
  originalText: string;
  fontResourceName: string;
  fontRefTag?: string;
  fontSize: number;
  textState: TextStateSnapshot;
};

export type TextReplacementCommand = {
  sourceRef: TextReplacementSourceRef;
  replacementText: string;
};

export type TextReplacementResult = {
  bytes: Buffer;
  applied: number;
  refs: TextReplacementSourceRef[];
};

type PageStream = {
  ref: PDFRef | null;
  dict: PDFDict;
  bytes: Uint8Array;
  tag: string;
};

const STANDARD_FONT_MAP: Readonly<Record<string, (typeof FontNames)[keyof typeof FontNames]>> = {
  Helvetica: FontNames.Helvetica,
  'Helvetica-Bold': FontNames.HelveticaBold,
  'Helvetica-Oblique': FontNames.HelveticaOblique,
  'Helvetica-BoldOblique': FontNames.HelveticaBoldOblique,
  'Times-Roman': FontNames.TimesRoman,
  'Times-Bold': FontNames.TimesRomanBold,
  'Times-Italic': FontNames.TimesRomanItalic,
  'Times-BoldItalic': FontNames.TimesRomanBoldItalic,
  Courier: FontNames.Courier,
  'Courier-Bold': FontNames.CourierBold,
  'Courier-Oblique': FontNames.CourierOblique,
  'Courier-BoldOblique': FontNames.CourierBoldOblique,
  Symbol: FontNames.Symbol,
  ZapfDingbats: FontNames.ZapfDingbats,
};

const LATIN_STANDARD_FONTS = new Set([
  'Helvetica',
  'Helvetica-Bold',
  'Helvetica-Oblique',
  'Helvetica-BoldOblique',
  'Times-Roman',
  'Times-Bold',
  'Times-Italic',
  'Times-BoldItalic',
  'Courier',
  'Courier-Bold',
  'Courier-Oblique',
  'Courier-BoldOblique',
]);

const UNSUPPORTED_OPERATORS = new Set([
  'TJ',
  "'",
  '"',
  'd0',
  'd1',
  'Do',
  'BI',
  'ID',
  'EI',
  'sh',
  'BMC',
  'BDC',
  'EMC',
  'MP',
  'DP',
  'BX',
  'EX',
]);

const ALLOWED_OPERATORS_IN_BT = new Set([
  'ET',
  'Tf',
  'Td',
  'TD',
  'Tm',
  'T*',
  'Tc',
  'Tw',
  'Tz',
  'TL',
  'Ts',
  'Tr',
  'Tj',
  'rg',
  'RG',
  'g',
  'G',
  'k',
  'K',
  'cs',
  'CS',
  'sc',
  'SC',
  'scn',
  'SCN',
  'q',
  'Q',
  'w',
  'J',
  'j',
  'M',
  'd',
  'ri',
  'i',
  'gs',
]);

const ALLOWED_OPERATORS_OUTSIDE_BT = new Set([
  'BT',
  'Tf',
  'Tc',
  'Tw',
  'Tz',
  'TL',
  'Ts',
  'Tr',
  'q',
  'Q',
  'cm',
  'w',
  'J',
  'j',
  'M',
  'd',
  'ri',
  'i',
  'gs',
  'm',
  'l',
  'c',
  'v',
  'y',
  'h',
  're',
  'S',
  's',
  'f',
  'F',
  'f*',
  'B',
  'B*',
  'b',
  'b*',
  'n',
  'W',
  'W*',
  'CS',
  'cs',
  'SC',
  'SCN',
  'sc',
  'scn',
  'G',
  'g',
  'RG',
  'rg',
  'K',
  'k',
]);

const afmFontCache = new Map<string, AfmFontInstance>();
const reverseEncodingCache = new Map<SupportedEncodingName, Map<number, number>>();

function resolveLimits(partial?: Partial<TextReplacementLimits>): TextReplacementLimits {
  if (!partial) return { ...DEFAULT_TEXT_REPLACEMENT_LIMITS };
  return { ...DEFAULT_TEXT_REPLACEMENT_LIMITS, ...partial };
}

function assertWithinDeadline(deadlineEpochMs: number): void {
  if (Date.now() > deadlineEpochMs) {
    throw new TextReplacementError(
      'RESOURCE_LIMIT',
      'PDF genuine text replacement exceeded the execution time limit.',
      408,
    );
  }
}

function sha256Hex(bytes: Uint8Array | Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isWhitespace(byte: number): boolean {
  return byte === 0 || byte === 9 || byte === 10 || byte === 12 || byte === 13 || byte === 32;
}

function isDelimiter(byte: number): boolean {
  return (
    byte === 0x28 || // (
    byte === 0x29 || // )
    byte === 0x3c || // <
    byte === 0x3e || // >
    byte === 0x5b || // [
    byte === 0x5d || // ]
    byte === 0x7b || // {
    byte === 0x7d || // }
    byte === 0x2f || // /
    byte === 0x25 // %
  );
}

function isHexDigit(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x46) ||
    (byte >= 0x61 && byte <= 0x66)
  );
}

function latin1FromBytes(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let out = '';
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  const scanLimit = Math.min(bytes.length, 1024);
  for (let i = 0; i + 5 <= scanLimit; i += 1) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

function hasEncryptTrailerMarker(bytes: Uint8Array): boolean {
  const tailLen = Math.min(bytes.length, 65_536);
  const tail = latin1FromBytes(bytes, bytes.length - tailLen, bytes.length);
  return /\/Encrypt\b/.test(tail);
}

function parseLiteralString(
  bytes: Uint8Array,
  start: number,
  limits: TextReplacementLimits,
  deadlineEpochMs: number,
): { value: Uint8Array; end: number } {
  if (bytes[start] !== 0x28) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Invalid literal string start.');
  }
  let depth = 1;
  let i = start + 1;
  const out: number[] = [];

  const pushByte = (val: number): void => {
    if (out.length + 1 > limits.maxStringBytes) {
      throw new TextReplacementError('RESOURCE_LIMIT', 'PDF string exceeds maximum supported size.', 413);
    }
    out.push(val & 0xff);
  };

  let steps = 0;
  while (i < bytes.length) {
    steps += 1;
    if ((steps & 0x3ff) === 0) assertWithinDeadline(deadlineEpochMs);

    const b = bytes[i];
    if (b === 0x28) {
      depth += 1;
      if (depth > limits.maxNestingDepth) {
        throw new TextReplacementError(
          'RESOURCE_LIMIT',
          'PDF literal string parenthesis nesting exceeds maximum supported depth.',
          413,
        );
      }
      pushByte(b);
      i += 1;
      continue;
    }
    if (b === 0x29) {
      depth -= 1;
      if (depth === 0) {
        return { value: Uint8Array.from(out), end: i + 1 };
      }
      pushByte(b);
      i += 1;
      continue;
    }
    if (b === 0x5c) {
      i += 1;
      if (i >= bytes.length) {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unterminated string escape.');
      }
      const e = bytes[i];
      if (e === 0x6e) { pushByte(0x0a); i += 1; continue; }
      if (e === 0x72) { pushByte(0x0d); i += 1; continue; }
      if (e === 0x74) { pushByte(0x09); i += 1; continue; }
      if (e === 0x62) { pushByte(0x08); i += 1; continue; }
      if (e === 0x66) { pushByte(0x0c); i += 1; continue; }
      if (e === 0x28 || e === 0x29 || e === 0x5c) { pushByte(e); i += 1; continue; }
      if (e === 0x0d) {
        i += 1;
        if (i < bytes.length && bytes[i] === 0x0a) i += 1;
        continue;
      }
      if (e === 0x0a) {
        i += 1;
        continue;
      }
      if (e >= 0x30 && e <= 0x37) {
        let oct = String.fromCharCode(e);
        i += 1;
        for (let k = 0; k < 2 && i < bytes.length && bytes[i] >= 0x30 && bytes[i] <= 0x37; k += 1) {
          oct += String.fromCharCode(bytes[i]);
          i += 1;
        }
        pushByte(parseInt(oct, 8));
        continue;
      }
      pushByte(e);
      i += 1;
      continue;
    }
    // Unescaped CR or CRLF in a PDF literal string normalizes to LF (ISO 32000-1 §7.3.4.2)
    if (b === 0x0d) {
      pushByte(0x0a);
      i += 1;
      if (i < bytes.length && bytes[i] === 0x0a) i += 1;
      continue;
    }
    pushByte(b);
    i += 1;
  }
  throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unterminated literal string.');
}

function parseHexString(
  bytes: Uint8Array,
  start: number,
  limits: TextReplacementLimits,
  deadlineEpochMs: number,
): { value: Uint8Array; end: number } {
  if (bytes[start] !== 0x3c) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Invalid hex string start.');
  }
  let i = start + 1;
  let hex = '';
  let steps = 0;
  while (i < bytes.length) {
    steps += 1;
    if ((steps & 0x3ff) === 0) assertWithinDeadline(deadlineEpochMs);

    const b = bytes[i];
    if (b === 0x3e) break;
    if (isWhitespace(b)) {
      i += 1;
      continue;
    }
    if (!isHexDigit(b)) {
      throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Invalid hex string character.');
    }
    if (hex.length + 1 > limits.maxStringBytes * 2) {
      throw new TextReplacementError('RESOURCE_LIMIT', 'PDF hex string exceeds maximum supported size.', 413);
    }
    hex += String.fromCharCode(b);
    i += 1;
  }
  if (i >= bytes.length || bytes[i] !== 0x3e) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unterminated hex string.');
  }
  if (hex.length % 2 === 1) hex += '0';
  const out = new Uint8Array(hex.length / 2);
  for (let p = 0; p < hex.length; p += 2) {
    out[p / 2] = parseInt(hex.slice(p, p + 2), 16);
  }
  return { value: out, end: i + 1 };
}

function parseName(
  bytes: Uint8Array,
  start: number,
  limits: TextReplacementLimits,
): { value: string; end: number } {
  let i = start + 1;
  let decoded = '';
  while (i < bytes.length) {
    const b = bytes[i];
    if (isWhitespace(b) || isDelimiter(b)) break;
    if (b === 0x23) {
      if (i + 2 >= bytes.length || !isHexDigit(bytes[i + 1]) || !isHexDigit(bytes[i + 2])) {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Malformed #XX hex escape in PDF name.');
      }
      const code = parseInt(latin1FromBytes(bytes, i + 1, i + 3), 16);
      if (code === 0) {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Illegal null byte #00 in PDF name.');
      }
      decoded += String.fromCharCode(code);
      i += 3;
    } else {
      decoded += String.fromCharCode(b);
      i += 1;
    }
    if (decoded.length > limits.maxNameBytes) {
      throw new TextReplacementError('RESOURCE_LIMIT', 'PDF name token exceeds maximum supported length.', 413);
    }
  }
  if (decoded.length === 0) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Empty PDF name token.');
  }
  return { value: decoded, end: i };
}

function parseNumber(bytes: Uint8Array, start: number): { value: number; raw: string; end: number } | null {
  let i = start;
  if (bytes[i] === 0x2b || bytes[i] === 0x2d) i += 1;
  let digits = false;
  let dot = false;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b >= 0x30 && b <= 0x39) {
      digits = true;
      i += 1;
      continue;
    }
    if (b === 0x2e && !dot) {
      dot = true;
      i += 1;
      continue;
    }
    break;
  }
  if (!digits) return null;
  // Number token must end at EOF, whitespace, or delimiter (prevents '12abc' or '1.2.3' splitting)
  if (i < bytes.length && !isWhitespace(bytes[i]) && !isDelimiter(bytes[i])) {
    return null;
  }
  const raw = latin1FromBytes(bytes, start, i);
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  return { value, raw, end: i };
}

/**
 * Safely skips over a PDF inline image (`BI <dict entries> ID <ws><binary data><ws>EI`)
 * so raw binary image bytes can never be misinterpreted as strings, comments, or Tj operators.
 */
function scanInlineImage(
  bytes: Uint8Array,
  afterBiIndex: number,
  limits: TextReplacementLimits,
  deadlineEpochMs: number,
): number {
  let i = afterBiIndex;
  const headerDelimStack: Array<'[' | '<<'> = [];
  let foundId = false;

  while (i < bytes.length) {
    assertWithinDeadline(deadlineEpochMs);
    const b = bytes[i];
    if (isWhitespace(b)) { i += 1; continue; }
    if (b === 0x25) {
      while (i < bytes.length && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i += 1;
      continue;
    }
    if (b === 0x28) {
      i = parseLiteralString(bytes, i, limits, deadlineEpochMs).end;
      continue;
    }
    if (b === 0x3c) {
      if (bytes[i + 1] === 0x3c) {
        headerDelimStack.push('<<');
        if (headerDelimStack.length > limits.maxNestingDepth) {
          throw new TextReplacementError('RESOURCE_LIMIT', 'Inline image header exceeds maximum nesting depth.', 413);
        }
        i += 2;
      } else {
        i = parseHexString(bytes, i, limits, deadlineEpochMs).end;
      }
      continue;
    }
    if (b === 0x3e && bytes[i + 1] === 0x3e) {
      if (headerDelimStack.pop() !== '<<') {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unmatched >> in inline image header.');
      }
      i += 2;
      continue;
    }
    if (b === 0x5b) {
      headerDelimStack.push('[');
      if (headerDelimStack.length > limits.maxNestingDepth) {
        throw new TextReplacementError('RESOURCE_LIMIT', 'Inline image header exceeds maximum nesting depth.', 413);
      }
      i += 1;
      continue;
    }
    if (b === 0x5d) {
      if (headerDelimStack.pop() !== '[') {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unmatched ] in inline image header.');
      }
      i += 1;
      continue;
    }
    if (b === 0x2f) {
      i = parseName(bytes, i, limits).end;
      continue;
    }
    const num = parseNumber(bytes, i);
    if (num) {
      i = num.end;
      continue;
    }
    let j = i;
    while (j < bytes.length && !isWhitespace(bytes[j]) && !isDelimiter(bytes[j])) j += 1;
    if (j === i) {
      throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Malformed token in inline image header.');
    }
    const word = latin1FromBytes(bytes, i, j);
    i = j;
    if (word === 'ID' && headerDelimStack.length === 0) {
      foundId = true;
      break;
    }
    if (word !== 'true' && word !== 'false' && word !== 'null') {
      throw new TextReplacementError('MALFORMED_CONTENT_STREAM', `Unexpected operator '${word}' inside inline image header.`);
    }
  }

  if (!foundId || i >= bytes.length || !isWhitespace(bytes[i])) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unterminated or malformed inline image ID boundary.');
  }

  // Advance past the single mandatory whitespace byte after ID (or CRLF pair)
  if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) i += 2;
  else i += 1;

  // Scan forward to `<whitespace>EI<whitespace | delimiter | EOF>`
  let steps = 0;
  for (let k = i; k + 1 < bytes.length; k += 1) {
    steps += 1;
    if ((steps & 0xfff) === 0) assertWithinDeadline(deadlineEpochMs);

    if (
      bytes[k] === 0x45 && // 'E'
      bytes[k + 1] === 0x49 && // 'I'
      k > i &&
      isWhitespace(bytes[k - 1]) &&
      (k + 2 === bytes.length || isWhitespace(bytes[k + 2]) || isDelimiter(bytes[k + 2]))
    ) {
      return k + 2;
    }
  }

  throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unterminated inline image (missing EI).');
}

export function tokenizeContentStream(
  bytes: Uint8Array,
  options?: { limits?: Partial<TextReplacementLimits>; deadlineEpochMs?: number },
): Token[] {
  const limits = resolveLimits(options?.limits);
  const deadlineEpochMs = options?.deadlineEpochMs ?? Date.now() + limits.maxExecutionMs;

  if (bytes.byteLength > limits.maxDecodedStreamBytes) {
    throw new TextReplacementError('RESOURCE_LIMIT', 'Decoded content stream exceeds maximum supported size.', 413);
  }

  const tokens: Token[] = [];
  const delimStack: Array<'[' | '<<'> = [];
  let i = 0;
  let steps = 0;

  const pushToken = (tok: Token): void => {
    if (tokens.length + 1 > limits.maxTokensPerStream) {
      throw new TextReplacementError('RESOURCE_LIMIT', 'Content stream exceeds maximum supported token count.', 413);
    }
    tokens.push(tok);
  };

  while (i < bytes.length) {
    steps += 1;
    if ((steps & 0x3ff) === 0) assertWithinDeadline(deadlineEpochMs);

    const b = bytes[i];
    if (isWhitespace(b)) {
      i += 1;
      continue;
    }
    if (b === 0x25) {
      while (i < bytes.length && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i += 1;
      continue;
    }
    if (b === 0x28) {
      const s = parseLiteralString(bytes, i, limits, deadlineEpochMs);
      pushToken({ type: 'literal', value: s.value, raw: latin1FromBytes(bytes, i, s.end), start: i, end: s.end });
      i = s.end;
      continue;
    }
    if (b === 0x3c) {
      if (bytes[i + 1] === 0x3c) {
        delimStack.push('<<');
        if (delimStack.length > limits.maxNestingDepth) {
          throw new TextReplacementError('RESOURCE_LIMIT', 'Content stream exceeds maximum nesting depth.', 413);
        }
        pushToken({ type: 'dictStart', raw: '<<', start: i, end: i + 2 });
        i += 2;
      } else {
        const s = parseHexString(bytes, i, limits, deadlineEpochMs);
        pushToken({ type: 'hex', value: s.value, raw: latin1FromBytes(bytes, i, s.end), start: i, end: s.end });
        i = s.end;
      }
      continue;
    }
    if (b === 0x3e && bytes[i + 1] === 0x3e) {
      if (delimStack.pop() !== '<<') {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unmatched dictionary close >> in content stream.');
      }
      pushToken({ type: 'dictEnd', raw: '>>', start: i, end: i + 2 });
      i += 2;
      continue;
    }
    if (b === 0x5b) {
      delimStack.push('[');
      if (delimStack.length > limits.maxNestingDepth) {
        throw new TextReplacementError('RESOURCE_LIMIT', 'Content stream exceeds maximum nesting depth.', 413);
      }
      pushToken({ type: 'arrayStart', raw: '[', start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (b === 0x5d) {
      if (delimStack.pop() !== '[') {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unmatched array close ] in content stream.');
      }
      pushToken({ type: 'arrayEnd', raw: ']', start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (b === 0x2f) {
      const n = parseName(bytes, i, limits);
      pushToken({ type: 'name', value: n.value, raw: latin1FromBytes(bytes, i, n.end), start: i, end: n.end });
      i = n.end;
      continue;
    }

    const num = parseNumber(bytes, i);
    if (num) {
      pushToken({ type: 'number', value: num.value, raw: num.raw, start: i, end: num.end });
      i = num.end;
      continue;
    }

    let j = i;
    while (j < bytes.length && !isWhitespace(bytes[j]) && !isDelimiter(bytes[j])) j += 1;
    if (j === i) {
      throw new TextReplacementError(
        'MALFORMED_CONTENT_STREAM',
        `Unexpected delimiter byte 0x${b.toString(16)} in content stream.`,
      );
    }
    if (j - i > limits.maxOperatorBytes) {
      throw new TextReplacementError('RESOURCE_LIMIT', 'Operator token exceeds maximum length.', 413);
    }
    const raw = latin1FromBytes(bytes, i, j);

    if (raw === 'true' || raw === 'false' || raw === 'null') {
      pushToken({ type: 'keyword', value: raw, raw, start: i, end: j });
      i = j;
      continue;
    }

    if (raw === 'BI' && delimStack.length === 0) {
      const eiEnd = scanInlineImage(bytes, j, limits, deadlineEpochMs);
      pushToken({ type: 'operator', value: 'BI', raw: latin1FromBytes(bytes, i, eiEnd), start: i, end: eiEnd });
      i = eiEnd;
      continue;
    }

    pushToken({ type: 'operator', value: raw, raw, start: i, end: j });
    i = j;
  }

  if (delimStack.length > 0) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unclosed array or dictionary in content stream.');
  }

  return tokens;
}

function asRefTag(ref: PDFRef | undefined, fallback: string): string {
  return ref ? ref.tag : fallback;
}

/**
 * Incrementally decompresses a FlateDecode stream while enforcing per-stream, per-document,
 * and execution-deadline budgets BEFORE excessive memory can be allocated.
 */
function decodeRawStreamBounded(
  streamObj: PDFRawStream,
  limits: TextReplacementLimits,
  budget: { totalBytes: number },
  deadlineEpochMs: number,
): Promise<Uint8Array> {
  const rawFilter = streamObj.dict.lookup(PDFName.of('Filter'));
  const rawParms = streamObj.dict.lookup(PDFName.of('DecodeParms'));

  if (!rawFilter) {
    const raw = streamObj.contents;
    if (raw.byteLength > limits.maxDecodedStreamBytes) {
      throw new TextReplacementError('RESOURCE_LIMIT', 'Decoded content stream exceeds maximum supported size.', 413);
    }
    if (budget.totalBytes + raw.byteLength > limits.maxTotalDecodedStreamBytes) {
      throw new TextReplacementError(
        'RESOURCE_LIMIT',
        'Total decoded content streams exceed document safety budget.',
        413,
      );
    }
    budget.totalBytes += raw.byteLength;
    return Promise.resolve(Uint8Array.from(raw));
  }

  let filterName: string | null = null;
  if (rawFilter instanceof PDFName) {
    filterName = rawFilter.decodeText();
  } else if (rawFilter instanceof PDFArray) {
    if (rawFilter.size() === 0) {
      filterName = 'NONE';
    } else if (rawFilter.size() === 1) {
      const first = streamObj.dict.context.lookup(rawFilter.get(0));
      if (first instanceof PDFName) filterName = first.decodeText();
    }
  }

  if (filterName === 'NONE') {
    const raw = streamObj.contents;
    if (raw.byteLength > limits.maxDecodedStreamBytes || budget.totalBytes + raw.byteLength > limits.maxTotalDecodedStreamBytes) {
      throw new TextReplacementError('RESOURCE_LIMIT', 'Decoded content stream exceeds maximum supported size.', 413);
    }
    budget.totalBytes += raw.byteLength;
    return Promise.resolve(Uint8Array.from(raw));
  }

  if (filterName !== 'FlateDecode') {
    throw new TextReplacementError(
      'UNSUPPORTED_PDF',
      `Content stream filter /${filterName ?? 'compound'} is outside the supported genuine replacement subset.`,
      422,
    );
  }

  // Reject Flate predictor parameters on content streams
  const parmsDict =
    rawParms instanceof PDFDict
      ? rawParms
      : rawParms instanceof PDFArray && rawParms.size() === 1
        ? streamObj.dict.context.lookupMaybe(rawParms.get(0), PDFDict)
        : undefined;
  if (parmsDict) {
    const predictor = parmsDict.lookupMaybe(PDFName.of('Predictor'), PDFNumber);
    if (predictor && predictor.asNumber() > 1) {
      throw new TextReplacementError('UNSUPPORTED_PDF', 'Content stream uses unsupported FlateDecode predictor.', 422);
    }
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const inflater = zlib.createInflate({ chunkSize: 64 * 1024 });
    const chunks: Buffer[] = [];
    let streamBytes = 0;
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      chunks.length = 0;
      reject(err);
    };

    inflater.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (Date.now() > deadlineEpochMs) {
        fail(
          new TextReplacementError(
            'RESOURCE_LIMIT',
            'PDF genuine text replacement exceeded the execution time limit.',
            408,
          ),
        );
        return;
      }
      streamBytes += chunk.length;
      if (streamBytes > limits.maxDecodedStreamBytes) {
        fail(
          new TextReplacementError(
            'RESOURCE_LIMIT',
            'Decoded content stream exceeds maximum supported size.',
            413,
          ),
        );
        return;
      }
      if (budget.totalBytes + streamBytes > limits.maxTotalDecodedStreamBytes) {
        fail(
          new TextReplacementError(
            'RESOURCE_LIMIT',
            'Total decoded content streams exceed document safety budget.',
            413,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    inflater.on('error', (err: Error) => {
      fail(
        new TextReplacementError(
          'MALFORMED_CONTENT_STREAM',
          `Failed to decode page content stream: ${err.message}`,
          422,
        ),
      );
    });

    inflater.on('end', () => {
      if (settled) return;
      settled = true;
      budget.totalBytes += streamBytes;
      resolve(new Uint8Array(Buffer.concat(chunks, streamBytes)));
    });

    inflater.end(Buffer.from(streamObj.contents));
  });
}

async function readPageStreams(
  doc: PDFDocument,
  page: PDFPage,
  pageIndex: number,
  limits: TextReplacementLimits,
  budget: { totalStreams: number; totalBytes: number },
  deadlineEpochMs: number,
): Promise<{ streams: PageStream[]; pageRefTag: string }> {
  assertWithinDeadline(deadlineEpochMs);
  const node = page.node;
  const pageRef = doc.context.getObjectRef(node);
  const pageRefTag = asRefTag(pageRef, `page-${pageIndex}`);
  const rawContents = node.get(PDFName.of('Contents'));
  if (!rawContents) return { streams: [], pageRefTag };

  const resolvedContents = rawContents instanceof PDFRef ? doc.context.lookup(rawContents) : rawContents;
  const refs: Array<PDFRef | null> = [];
  const objects: Array<PDFStream | PDFRawStream> = [];

  if (resolvedContents instanceof PDFArray) {
    if (resolvedContents.size() > limits.maxContentStreamsPerPage) {
      throw new TextReplacementError(
        'RESOURCE_LIMIT',
        'Page has too many content streams for the supported replacement subset.',
        413,
      );
    }
    for (let i = 0; i < resolvedContents.size(); i += 1) {
      const item = resolvedContents.get(i);
      if (item instanceof PDFRef) {
        const obj = doc.context.lookup(item);
        if (!(obj instanceof PDFRawStream) && !(obj instanceof PDFStream)) {
          throw new TextReplacementError('UNSUPPORTED_PDF', 'Only direct/raw page content streams are supported in this stage.');
        }
        refs.push(item);
        objects.push(obj);
      } else if (item instanceof PDFRawStream || item instanceof PDFStream) {
        refs.push(null);
        objects.push(item);
      } else {
        throw new TextReplacementError('UNSUPPORTED_PDF', 'Only direct/raw page content streams are supported in this stage.');
      }
    }
  } else if (resolvedContents instanceof PDFRawStream || resolvedContents instanceof PDFStream) {
    const ref = rawContents instanceof PDFRef ? rawContents : doc.context.getObjectRef(resolvedContents);
    refs.push(ref ?? null);
    objects.push(resolvedContents);
  } else {
    throw new TextReplacementError('UNSUPPORTED_PDF', 'Only direct/raw page content streams are supported in this stage.');
  }

  budget.totalStreams += objects.length;
  if (budget.totalStreams > limits.maxContentStreamsPerDocument) {
    throw new TextReplacementError(
      'RESOURCE_LIMIT',
      'Document exceeds maximum supported content stream count.',
      413,
    );
  }

  const streams: PageStream[] = [];
  for (let idx = 0; idx < objects.length; idx += 1) {
    assertWithinDeadline(deadlineEpochMs);
    const obj = objects[idx];
    let decoded: Uint8Array;
    if (obj instanceof PDFRawStream) {
      decoded = await decodeRawStreamBounded(obj, limits, budget, deadlineEpochMs);
    } else {
      try {
        decoded = obj.getContents();
      } catch (error) {
        throw new TextReplacementError(
          'MALFORMED_CONTENT_STREAM',
          `Failed to decode page content stream: ${(error as Error).message}`,
        );
      }
      if (
        decoded.byteLength > limits.maxDecodedStreamBytes ||
        budget.totalBytes + decoded.byteLength > limits.maxTotalDecodedStreamBytes
      ) {
        throw new TextReplacementError('RESOURCE_LIMIT', 'Decoded content stream exceeds maximum supported size.', 413);
      }
      budget.totalBytes += decoded.byteLength;
    }

    streams.push({
      ref: refs[idx],
      dict: obj.dict,
      bytes: decoded,
      tag: refs[idx]?.tag ?? `${pageRefTag}-inline-stream-${idx}`,
    });
  }

  return { streams, pageRefTag };
}

function getFontResources(page: PDFPage): PDFDict {
  const resources = page.node.Resources();
  if (!(resources instanceof PDFDict)) {
    throw new TextReplacementError('UNSUPPORTED_PDF', 'Page has no supported Resources dictionary.');
  }
  const fontDict = resources.lookupMaybe(PDFName.of('Font'), PDFDict);
  if (!(fontDict instanceof PDFDict)) {
    throw new TextReplacementError('UNSUPPORTED_FONT', 'Page has no supported Font resources.');
  }
  return fontDict;
}

function getReverseEncoding(encoding: SupportedEncodingName): Map<number, number> {
  const cached = reverseEncodingCache.get(encoding);
  if (cached) return cached;
  const enc = Encodings[encoding];
  const map = new Map<number, number>();
  for (const key of Object.keys(enc.supportedCodePoints as unknown as Record<string, unknown>)) {
    const codePoint = Number(key);
    if (!enc.canEncodeUnicodeCodePoint(codePoint)) continue;
    const mapped = enc.encodeUnicodeCodePoint(codePoint);
    if (mapped && Number.isInteger(mapped.code)) {
      map.set(mapped.code, codePoint);
    }
  }
  reverseEncodingCache.set(encoding, map);
  return map;
}

function getAfmFont(baseFont: string): AfmFontInstance {
  const cached = afmFontCache.get(baseFont);
  if (cached) return cached;
  const fontEnum = STANDARD_FONT_MAP[baseFont];
  if (!fontEnum) {
    throw new TextReplacementError('UNSUPPORTED_FONT', `Base font ${baseFont} is outside the Standard-14 subset.`);
  }
  const loaded = Font.load(fontEnum);
  afmFontCache.set(baseFont, loaded);
  return loaded;
}

function resolveFontInfo(doc: PDFDocument, page: PDFPage, fontResourceName: string): FontInfo {
  const fonts = getFontResources(page);
  const rawFontEntry = fonts.get(PDFName.of(fontResourceName));
  if (!rawFontEntry) {
    throw new TextReplacementError('UNSUPPORTED_FONT', `Font resource /${fontResourceName} is missing from page Resources.`);
  }
  const fontRef = rawFontEntry instanceof PDFRef ? rawFontEntry : doc.context.getObjectRef(rawFontEntry);
  const fontRefTag = fontRef ? fontRef.tag : `direct:${fontResourceName}`;
  const fontDict = rawFontEntry instanceof PDFRef ? doc.context.lookup(rawFontEntry) : rawFontEntry;
  if (!(fontDict instanceof PDFDict)) {
    throw new TextReplacementError('UNSUPPORTED_FONT', `Font resource /${fontResourceName} is not a supported dictionary.`);
  }

  const dictType = fontDict.lookup(PDFName.of('Type'));
  if (dictType !== undefined && (!(dictType instanceof PDFName) || dictType.decodeText() !== 'Font')) {
    throw new TextReplacementError('UNSUPPORTED_FONT', `Font resource /${fontResourceName} has invalid /Type.`);
  }

  const subtype = fontDict.lookup(PDFName.of('Subtype'));
  if (!(subtype instanceof PDFName) || subtype.decodeText() !== 'Type1') {
    throw new TextReplacementError('UNSUPPORTED_FONT', `Font /${fontResourceName} is not a supported simple Type1 font.`);
  }

  const baseFont = fontDict.lookup(PDFName.of('BaseFont'));
  const baseFontName = baseFont instanceof PDFName ? baseFont.decodeText() : '';
  if (!(baseFontName in STANDARD_FONT_MAP)) {
    throw new TextReplacementError(
      'UNSUPPORTED_FONT',
      `Font /${fontResourceName} base font ${baseFontName || '(unknown)'} is not in the supported Standard-14 subset.`,
    );
  }

  // Reject embedded/custom Type1 overrides that could diverge from canonical Standard-14 AFM metrics
  if (
    fontDict.has(PDFName.of('FontDescriptor')) ||
    fontDict.has(PDFName.of('Widths')) ||
    fontDict.has(PDFName.of('FirstChar')) ||
    fontDict.has(PDFName.of('LastChar'))
  ) {
    throw new TextReplacementError(
      'UNSUPPORTED_FONT',
      `Font /${fontResourceName} defines custom Widths or FontDescriptor overrides outside the pure Standard-14 subset.`,
    );
  }

  if (fontDict.has(PDFName.of('ToUnicode'))) {
    throw new TextReplacementError(
      'UNSUPPORTED_ENCODING',
      `Font /${fontResourceName} has ToUnicode mapping, which is outside the supported subset.`,
    );
  }

  const rawEncoding = fontDict.get(PDFName.of('Encoding'));
  const encodingObj = rawEncoding instanceof PDFRef ? doc.context.lookup(rawEncoding) : rawEncoding;
  if (encodingObj instanceof PDFDict) {
    throw new TextReplacementError(
      'UNSUPPORTED_ENCODING',
      `Font /${fontResourceName} uses a custom dictionary /Differences encoding.`,
    );
  }

  let encoding: SupportedEncodingName;
  if (LATIN_STANDARD_FONTS.has(baseFontName)) {
    if (!(encodingObj instanceof PDFName)) {
      throw new TextReplacementError(
        'UNSUPPORTED_ENCODING',
        `Font /${fontResourceName} is missing an explicit /WinAnsiEncoding declaration.`,
      );
    }
    const encName = encodingObj.decodeText();
    if (encName !== 'WinAnsiEncoding') {
      throw new TextReplacementError(
        'UNSUPPORTED_ENCODING',
        `Font /${fontResourceName} uses unsupported encoding /${encName}.`,
      );
    }
    encoding = 'WinAnsi';
  } else if (baseFontName === 'Symbol') {
    if (encodingObj !== undefined && (!(encodingObj instanceof PDFName) || encodingObj.decodeText() !== 'SymbolEncoding')) {
      throw new TextReplacementError('UNSUPPORTED_ENCODING', `Font /${fontResourceName} uses unsupported Symbol encoding.`);
    }
    encoding = 'Symbol';
  } else {
    if (
      encodingObj !== undefined &&
      (!(encodingObj instanceof PDFName) || encodingObj.decodeText() !== 'ZapfDingbatsEncoding')
    ) {
      throw new TextReplacementError(
        'UNSUPPORTED_ENCODING',
        `Font /${fontResourceName} uses unsupported ZapfDingbats encoding.`,
      );
    }
    encoding = 'ZapfDingbats';
  }

  return {
    resourceName: fontResourceName,
    fontRefTag,
    baseFont: baseFontName,
    encoding,
    encodingObj: Encodings[encoding],
    reverseEncoding: getReverseEncoding(encoding),
    afmFont: getAfmFont(baseFontName),
  };
}

function decodeFontBytes(bytes: Uint8Array, font: FontInfo): string {
  let out = '';
  for (const b of bytes) {
    const codePoint = font.reverseEncoding.get(b);
    if (codePoint === undefined) {
      throw new TextReplacementError(
        'UNSUPPORTED_ENCODING',
        `Byte 0x${b.toString(16)} is not decodable in supported encoding ${font.encoding}.`,
      );
    }
    out += String.fromCodePoint(codePoint);
  }
  return out;
}

function encodeTextForFont(text: string, font: FontInfo, maxLen: number): Uint8Array {
  if (text.length > maxLen) {
    throw new TextReplacementError('RESOURCE_LIMIT', 'Replacement text exceeds maximum supported length.', 413);
  }
  const out: number[] = [];
  for (const ch of text) {
    const codePoint = ch.codePointAt(0);
    if (codePoint === undefined) continue;
    if (!font.encodingObj.canEncodeUnicodeCodePoint(codePoint)) {
      throw new TextReplacementError(
        'GLYPH_MISSING',
        `Character U+${codePoint.toString(16).toUpperCase().padStart(4, '0')} is not available in font /${font.resourceName} (${font.baseFont} / ${font.encoding}).`,
      );
    }
    const mapped = font.encodingObj.encodeUnicodeCodePoint(codePoint);
    const glyphWidth = font.afmFont.getWidthOfGlyph(mapped.name);
    if (typeof glyphWidth !== 'number' || !Number.isFinite(glyphWidth)) {
      throw new TextReplacementError(
        'GLYPH_MISSING',
        `Glyph '${mapped.name}' is missing metrics in font /${font.resourceName}.`,
      );
    }
    out.push(mapped.code & 0xff);
  }
  return Uint8Array.from(out);
}

/**
 * Computes exact horizontal text-space displacement in points per ISO 32000-1 §9.4.4:
 *   tx = sum( ((w0 / 1000) * Tfs + Tc + (byte === 0x20 ? Tw : 0)) * (Tz / 100) )
 * Purely reads immutable Standard-14 AFM tables without mutating any PDFDocument.
 */
function computeEffectiveAdvancePt(
  encodedBytes: Uint8Array,
  font: FontInfo,
  fontSize: number,
  tc: number,
  tw: number,
  tz: number,
): number {
  const th = tz / 100;
  let totalAdvance = 0;
  for (const code of encodedBytes) {
    const codePoint = font.reverseEncoding.get(code);
    if (codePoint === undefined) {
      throw new TextReplacementError(
        'UNSUPPORTED_ENCODING',
        `Byte 0x${code.toString(16)} is not decodable in ${font.encoding}.`,
      );
    }
    const mapped = font.encodingObj.encodeUnicodeCodePoint(codePoint);
    const w0 = font.afmFont.getWidthOfGlyph(mapped.name);
    if (typeof w0 !== 'number' || !Number.isFinite(w0)) {
      throw new TextReplacementError('GLYPH_MISSING', `Glyph '${mapped.name}' has no width in ${font.baseFont}.`);
    }
    const charAdvance = (w0 / 1000) * fontSize + tc + (code === 0x20 ? tw : 0);
    totalAdvance += charAdvance * th;
  }
  return totalAdvance;
}

export async function loadPdfForTextReplacement(
  bytes: Uint8Array | Buffer,
  partialLimits?: Partial<TextReplacementLimits>,
): Promise<PDFDocument> {
  const limits = resolveLimits(partialLimits);
  if (!bytes || bytes.byteLength === 0) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'PDF input is empty.', 422);
  }
  if (bytes.byteLength > limits.maxInputDocumentBytes) {
    throw new TextReplacementError('RESOURCE_LIMIT', 'PDF input exceeds maximum supported document size.', 413);
  }
  if (!hasPdfHeader(bytes)) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Input does not contain a valid %PDF- header.', 422);
  }
  if (hasEncryptTrailerMarker(bytes)) {
    throw new TextReplacementError(
      'UNSUPPORTED_PDF',
      'Encrypted PDFs are not supported for genuine text replacement.',
      422,
    );
  }

  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: false });
  } catch (error) {
    const message = String((error as Error)?.message || error);
    if (/encrypt/i.test(message)) {
      throw new TextReplacementError(
        'UNSUPPORTED_PDF',
        'Encrypted PDFs are not supported for genuine text replacement.',
        422,
      );
    }
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', `Unable to load PDF for text replacement: ${message}`, 422);
  }

  if (doc.isEncrypted || doc.context.trailerInfo.Encrypt !== undefined) {
    throw new TextReplacementError(
      'UNSUPPORTED_PDF',
      'Encrypted PDFs are not supported for genuine text replacement.',
      422,
    );
  }
  const pageCount = doc.getPageCount();
  if (pageCount <= 0) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'PDF contains no pages.', 422);
  }
  if (pageCount > limits.maxPages) {
    throw new TextReplacementError('RESOURCE_LIMIT', 'PDF exceeds maximum supported page count.', 413);
  }
  return doc;
}

function assertSupportedDocumentStructure(
  doc: PDFDocument,
  limits: TextReplacementLimits,
  deadlineEpochMs: number,
): void {
  const catalog = doc.catalog;

  const directSigFlags = catalog.lookupMaybe(PDFName.of('SigFlags'), PDFNumber);
  if (directSigFlags && (directSigFlags.asNumber() & 3) !== 0) {
    throw new TextReplacementError('UNSUPPORTED_PDF', 'Signed PDFs are not supported for genuine text replacement.', 409);
  }

  const perms = catalog.lookupMaybe(PDFName.of('Perms'), PDFDict);
  if (
    perms &&
    (perms.has(PDFName.of('DocMDP')) || perms.has(PDFName.of('UR')) || perms.has(PDFName.of('UR3')))
  ) {
    throw new TextReplacementError(
      'UNSUPPORTED_PDF',
      'Certified or usage-rights-restricted PDFs (DocMDP/UR) are not supported for genuine text replacement.',
      409,
    );
  }

  if (catalog.has(PDFName.of('Collection'))) {
    throw new TextReplacementError(
      'UNSUPPORTED_PDF',
      'PDF Portfolios/Collections are not supported for genuine text replacement.',
      422,
    );
  }

  const acroForm = catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (acroForm) {
    const sigFlags = acroForm.lookupMaybe(PDFName.of('SigFlags'), PDFNumber);
    if (sigFlags && (sigFlags.asNumber() & 3) !== 0) {
      throw new TextReplacementError('UNSUPPORTED_PDF', 'Signed PDFs are not supported for genuine text replacement.', 409);
    }
    if (acroForm.has(PDFName.of('XFA'))) {
      throw new TextReplacementError('UNSUPPORTED_PDF', 'Dynamic XFA forms are not supported for genuine text replacement.', 422);
    }
  }

  let objectCount = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    objectCount += 1;
    if ((objectCount & 0x3ff) === 0) assertWithinDeadline(deadlineEpochMs);
    if (objectCount > limits.maxIndirectObjects) {
      throw new TextReplacementError(
        'RESOURCE_LIMIT',
        'PDF indirect object graph exceeds maximum inspection budget.',
        413,
      );
    }
    if (obj instanceof PDFDict) {
      const type = obj.lookup(PDFName.of('Type'));
      const typeName = type instanceof PDFName ? type.decodeText() : '';
      if (typeName === 'Sig' || typeName === 'DocTimeStamp' || typeName === 'SigFieldLock') {
        throw new TextReplacementError('UNSUPPORTED_PDF', 'Signed PDFs are not supported for genuine text replacement.', 409);
      }
      const ft = obj.lookup(PDFName.of('FT'));
      if (ft instanceof PDFName && ft.decodeText() === 'Sig') {
        throw new TextReplacementError('UNSUPPORTED_PDF', 'Signed PDFs are not supported for genuine text replacement.', 409);
      }
      if (obj.has(PDFName.of('ByteRange'))) {
        throw new TextReplacementError('UNSUPPORTED_PDF', 'Signed PDFs are not supported for genuine text replacement.', 409);
      }
      const transformMethod = obj.lookup(PDFName.of('TransformMethod'));
      if (
        transformMethod instanceof PDFName &&
        ['DocMDP', 'FieldMDP', 'UR', 'UR3'].includes(transformMethod.decodeText())
      ) {
        throw new TextReplacementError(
          'UNSUPPORTED_PDF',
          'Certified PDFs (DocMDP/FieldMDP) are not supported for genuine text replacement.',
          409,
        );
      }
    }
  }
}

function collectPageRefTags(doc: PDFDocument): string[] {
  return doc.getPages().map((page, index) => asRefTag(doc.context.getObjectRef(page.node), `page-${index}`));
}

function multiplyMatrix(m1: Matrix6, m2: Matrix6): Matrix6 {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + b1 * c2,
    a1 * b2 + b1 * d2,
    c1 * a2 + d1 * c2,
    c1 * b2 + d1 * d2,
    e1 * a2 + f1 * c2 + e2,
    e1 * b2 + f1 * d2 + f2,
  ];
}

function isNonDegenerateMatrix(m: Matrix6): boolean {
  if (!m.every(Number.isFinite)) return false;
  const det = m[0] * m[3] - m[1] * m[2];
  return Number.isFinite(det) && Math.abs(det) > 1e-8;
}

function isSupportedTextTransform(m: Matrix6): boolean {
  const [a, b, c, d, e, f] = m;
  if (![a, b, c, d, e, f].every(Number.isFinite)) return false;
  if (Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6) return false; // no rotation or skew
  if (a <= 0 || d <= 0) return false; // no zero/mirror scaling
  if (Math.abs(a - d) > Math.max(1e-5, a * 1e-4)) return false; // uniform X/Y scaling
  return true;
}

function cloneGraphicsState(gs: GraphicsState): GraphicsState {
  return {
    ctm: [...gs.ctm] as Matrix6,
    hasActiveClip: gs.hasActiveClip,
    fontResourceName: gs.fontResourceName,
    fontSize: gs.fontSize,
    tc: gs.tc,
    tw: gs.tw,
    tz: gs.tz,
    tl: gs.tl,
    ts: gs.ts,
    tr: gs.tr,
  };
}

function expectExactNumbers(operands: Token[], count: number, opName: string): number[] {
  if (operands.length !== count || !operands.every((o) => o.type === 'number')) {
    throw new TextReplacementError(
      'MALFORMED_CONTENT_STREAM',
      `Operator '${opName}' requires exactly ${count} numeric operand(s).`,
    );
  }
  return operands.map((o) => (o as Extract<Token, { type: 'number' }>).value);
}

function expectZeroOperands(operands: Token[], opName: string): void {
  if (operands.length !== 0) {
    throw new TextReplacementError(
      'MALFORMED_CONTENT_STREAM',
      `Operator '${opName}' does not accept operands.`,
    );
  }
}

function validateGraphicsOperatorOperands(opName: string, operands: Token[]): void {
  switch (opName) {
    case 'h':
    case 'S':
    case 's':
    case 'f':
    case 'F':
    case 'f*':
    case 'B':
    case 'B*':
    case 'b':
    case 'b*':
    case 'n':
    case 'W':
    case 'W*':
      expectZeroOperands(operands, opName);
      return;
    case 'w':
    case 'M':
    case 'g':
    case 'G':
    case 'i':
    case 'J':
    case 'j':
      expectExactNumbers(operands, 1, opName);
      return;
    case 'm':
    case 'l':
      expectExactNumbers(operands, 2, opName);
      return;
    case 'rg':
    case 'RG':
      expectExactNumbers(operands, 3, opName);
      return;
    case 'v':
    case 'y':
    case 're':
    case 'k':
    case 'K':
      expectExactNumbers(operands, 4, opName);
      return;
    case 'c':
      expectExactNumbers(operands, 6, opName);
      return;
    case 'ri':
    case 'cs':
    case 'CS':
    case 'gs':
      if (operands.length !== 1 || operands[0].type !== 'name') {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', `Operator '${opName}' requires 1 name operand.`);
      }
      return;
    case 'd': {
      // Dash pattern: [ number* ] phase d
      if (
        operands.length < 3 ||
        operands[0].type !== 'arrayStart' ||
        operands[operands.length - 2].type !== 'arrayEnd' ||
        operands[operands.length - 1].type !== 'number'
      ) {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', "Operator 'd' requires '[...] phase' operands.");
      }
      for (let k = 1; k < operands.length - 2; k += 1) {
        if (operands[k].type !== 'number') {
          throw new TextReplacementError('MALFORMED_CONTENT_STREAM', "Operator 'd' dash array accepts numbers only.");
        }
      }
      return;
    }
    case 'sc':
    case 'SC':
    case 'scn':
    case 'SCN':
      if (operands.length < 1 || operands.length > 5 || !operands.every((o) => o.type === 'number' || o.type === 'name')) {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', `Operator '${opName}' has invalid color operands.`);
      }
      return;
    default:
      return;
  }
}

/**
 * Single-pass linear scanner across a page's content stream(s), tracking q/Q graphics state,
 * CTM, text state (Tf, Tc, Tw, Tz, TL, Ts, Tr), and text matrices (Tm, Tlm) accurately.
 */
function scanStreamOccurrences(
  doc: PDFDocument,
  pageIndex: number,
  page: PDFPage,
  pageRefTag: string,
  streamIndex: number,
  stream: PageStream,
  tokens: Token[],
  gsState: { current: GraphicsState; stack: GraphicsState[] },
  limits: TextReplacementLimits,
  deadlineEpochMs: number,
): TjOccurrence[] {
  const occurrences: TjOccurrence[] = [];
  const fontCache = new Map<string, FontInfo>();
  let inText = false;
  let pendingClip = false;
  let tm: Matrix6 = [1, 0, 0, 1, 0, 0];
  let tlm: Matrix6 = [1, 0, 0, 1, 0, 0];
  let arrayDepth = 0;
  let dictDepth = 0;
  let operandStart = 0;
  let opIndex = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    if ((i & 0x3ff) === 0) assertWithinDeadline(deadlineEpochMs);

    const t = tokens[i];
    if (t.type === 'arrayStart') { arrayDepth += 1; continue; }
    if (t.type === 'arrayEnd') { arrayDepth -= 1; continue; }
    if (t.type === 'dictStart') { dictDepth += 1; continue; }
    if (t.type === 'dictEnd') { dictDepth -= 1; continue; }
    if (t.type !== 'operator' || arrayDepth > 0 || dictDepth > 0) continue;

    if (opIndex + 1 > limits.maxOperatorsPerStream) {
      throw new TextReplacementError('RESOURCE_LIMIT', 'Content stream exceeds maximum supported operator count.', 413);
    }

    const operands = tokens.slice(operandStart, i);
    const name = t.value;

    if (UNSUPPORTED_OPERATORS.has(name)) {
      if (name === 'Do' && operands.length === 1 && operands[0].type === 'name') {
        const xObjName = operands[0].value;
        const xObjDict = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
        const xObjTarget = xObjDict?.lookup(PDFName.of(xObjName));
        const subtype = xObjTarget instanceof PDFDict ? xObjTarget.lookup(PDFName.of('Subtype')) : undefined;
        const subtypeName = subtype instanceof PDFName ? subtype.decodeText() : 'XObject';
        throw new TextReplacementError(
          'UNSUPPORTED_OPERATOR',
          `XObject operator Do (/${xObjName}, Subtype /${subtypeName}) is outside the supported genuine replacement subset.`,
        );
      }
      throw new TextReplacementError(
        'UNSUPPORTED_OPERATOR',
        `Operator ${name} is outside the supported genuine replacement subset.`,
      );
    }

    if (inText) {
      if (name === 'BT') {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Nested BT inside an active text object is invalid.');
      }
      if (!ALLOWED_OPERATORS_IN_BT.has(name)) {
        if (ALLOWED_OPERATORS_OUTSIDE_BT.has(name)) {
          throw new TextReplacementError(
            'UNSUPPORTED_OPERATOR',
            `Operator ${name} inside BT/ET is outside the supported genuine replacement subset.`,
          );
        }
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', `Unrecognized PDF operator '${name}'.`);
      }
    } else {
      if (name === 'ET') {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unmatched ET outside a text object.');
      }
      if (name === 'Tj' || name === 'Td' || name === 'TD' || name === 'Tm' || name === 'T*') {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', `Text operator '${name}' is invalid outside BT/ET.`);
      }
      if (!ALLOWED_OPERATORS_OUTSIDE_BT.has(name)) {
        throw new TextReplacementError('MALFORMED_CONTENT_STREAM', `Unrecognized PDF operator '${name}'.`);
      }
    }

    const gs = gsState.current;

    switch (name) {
      case 'q': {
        expectZeroOperands(operands, 'q');
        if (gsState.stack.length + 1 > limits.maxNestingDepth) {
          throw new TextReplacementError('RESOURCE_LIMIT', 'Graphics state q/Q stack exceeds maximum depth.', 413);
        }
        gsState.stack.push(cloneGraphicsState(gs));
        break;
      }
      case 'Q': {
        expectZeroOperands(operands, 'Q');
        const popped = gsState.stack.pop();
        if (!popped) {
          throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unmatched Q graphics-state restore.');
        }
        gsState.current = popped;
        break;
      }
      case 'cm': {
        const m = expectExactNumbers(operands, 6, 'cm') as Matrix6;
        if (!isNonDegenerateMatrix(m)) {
          throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Degenerate or non-finite cm transformation matrix.');
        }
        gs.ctm = multiplyMatrix(m, gs.ctm);
        break;
      }
      case 'W':
      case 'W*': {
        expectZeroOperands(operands, name);
        pendingClip = true;
        break;
      }
      case 'S':
      case 's':
      case 'f':
      case 'F':
      case 'f*':
      case 'B':
      case 'B*':
      case 'b':
      case 'b*':
      case 'n': {
        expectZeroOperands(operands, name);
        if (pendingClip) {
          gs.hasActiveClip = true;
          pendingClip = false;
        }
        break;
      }
      case 'BT': {
        expectZeroOperands(operands, 'BT');
        inText = true;
        tm = [1, 0, 0, 1, 0, 0];
        tlm = [1, 0, 0, 1, 0, 0];
        break;
      }
      case 'ET': {
        expectZeroOperands(operands, 'ET');
        inText = false;
        break;
      }
      case 'Tf': {
        if (operands.length !== 2 || operands[0].type !== 'name' || operands[1].type !== 'number') {
          throw new TextReplacementError('MALFORMED_CONTENT_STREAM', "Operator 'Tf' requires '/FontName size' operands.");
        }
        const fSize = operands[1].value;
        if (!Number.isFinite(fSize) || fSize <= 0) {
          throw new TextReplacementError('MALFORMED_CONTENT_STREAM', "Operator 'Tf' requires a positive finite font size.");
        }
        gs.fontResourceName = operands[0].value;
        gs.fontSize = fSize;
        break;
      }
      case 'Tc': {
        const [v] = expectExactNumbers(operands, 1, 'Tc');
        gs.tc = v;
        break;
      }
      case 'Tw': {
        const [v] = expectExactNumbers(operands, 1, 'Tw');
        gs.tw = v;
        break;
      }
      case 'Tz': {
        const [v] = expectExactNumbers(operands, 1, 'Tz');
        if (v <= 0) {
          throw new TextReplacementError('UNSUPPORTED_OPERATOR', 'Non-positive horizontal scaling Tz is not supported.');
        }
        gs.tz = v;
        break;
      }
      case 'TL': {
        const [v] = expectExactNumbers(operands, 1, 'TL');
        gs.tl = v;
        break;
      }
      case 'Ts': {
        const [v] = expectExactNumbers(operands, 1, 'Ts');
        gs.ts = v;
        break;
      }
      case 'Tr': {
        const [v] = expectExactNumbers(operands, 1, 'Tr');
        if (!Number.isInteger(v) || v < 0 || v > 7) {
          throw new TextReplacementError('MALFORMED_CONTENT_STREAM', "Operator 'Tr' requires an integer rendering mode 0..7.");
        }
        gs.tr = v;
        break;
      }
      case 'Tm': {
        const m = expectExactNumbers(operands, 6, 'Tm') as Matrix6;
        if (!isNonDegenerateMatrix(m)) {
          throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Degenerate or non-finite Tm text matrix.');
        }
        tm = [...m] as Matrix6;
        tlm = [...m] as Matrix6;
        break;
      }
      case 'Td':
      case 'TD': {
        const [tx, ty] = expectExactNumbers(operands, 2, name);
        if (name === 'TD') gs.tl = -ty;
        tlm = multiplyMatrix([1, 0, 0, 1, tx, ty], tlm);
        tm = [...tlm] as Matrix6;
        break;
      }
      case 'T*': {
        expectZeroOperands(operands, 'T*');
        tlm = multiplyMatrix([1, 0, 0, 1, 0, -gs.tl], tlm);
        tm = [...tlm] as Matrix6;
        break;
      }
      case 'Tj': {
        if (operands.length !== 1 || (operands[0].type !== 'literal' && operands[0].type !== 'hex')) {
          throw new TextReplacementError(
            'MALFORMED_CONTENT_STREAM',
            'Operator Tj requires exactly 1 literal or hexadecimal string operand.',
          );
        }
        if (gs.tr !== 0) {
          throw new TextReplacementError(
            'UNSUPPORTED_OPERATOR',
            `Text rendering mode Tr=${gs.tr} is outside the supported genuine replacement subset.`,
          );
        }
        if (gs.hasActiveClip) {
          throw new TextReplacementError(
            'UNSUPPORTED_OPERATOR',
            'Clipped text (active W/W* clipping path) is outside the supported genuine replacement subset.',
          );
        }
        if (!isSupportedTextTransform(gs.ctm) || !isSupportedTextTransform(tm)) {
          throw new TextReplacementError(
            'UNSUPPORTED_OPERATOR',
            'Rotated, skewed, mirrored, or non-uniformly scaled text transformations are outside the supported subset.',
          );
        }
        if (!gs.fontResourceName || gs.fontSize === undefined || !Number.isFinite(gs.fontSize) || gs.fontSize <= 0) {
          throw new TextReplacementError('UNSUPPORTED_PDF', 'Tj operation missing supported font state.');
        }

        let font = fontCache.get(gs.fontResourceName);
        if (!font) {
          font = resolveFontInfo(doc, page, gs.fontResourceName);
          fontCache.set(gs.fontResourceName, font);
        }

        const stringTok = operands[0] as Extract<Token, { type: 'literal' | 'hex' }>;
        const originalText = decodeFontBytes(stringTok.value, font);
        const advancePt = computeEffectiveAdvancePt(stringTok.value, font, gs.fontSize, gs.tc, gs.tw, gs.tz);
        tm = multiplyMatrix([1, 0, 0, 1, advancePt, 0], tm);

        occurrences.push({
          pageIndex,
          pageRefTag,
          streamRefTag: stream.tag,
          streamIndex,
          operatorIndex: opIndex,
          operatorTokenStart: operandStart,
          operatorTokenEnd: i,
          stringTokenStart: stringTok.start,
          stringTokenEnd: stringTok.end,
          stringTokenKind: stringTok.type,
          originalBytes: Uint8Array.from(stringTok.value),
          originalText,
          fontResourceName: gs.fontResourceName,
          fontRefTag: font.fontRefTag,
          fontSize: gs.fontSize,
          textState: { tc: gs.tc, tw: gs.tw, tz: gs.tz, ts: gs.ts },
        });
        break;
      }
      default: {
        validateGraphicsOperatorOperands(name, operands);
        break;
      }
    }

    opIndex += 1;
    operandStart = i + 1;
  }

  if (inText) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Unclosed BT text object at end of content stream.');
  }
  if (operandStart < tokens.length) {
    throw new TextReplacementError('MALFORMED_CONTENT_STREAM', 'Trailing operands without operator at end of content stream.');
  }

  return occurrences;
}

function createInitialGraphicsState(): { current: GraphicsState; stack: GraphicsState[] } {
  return {
    current: {
      ctm: [1, 0, 0, 1, 0, 0],
      hasActiveClip: false,
      tc: 0,
      tw: 0,
      tz: 100,
      tl: 0,
      ts: 0,
      tr: 0,
    },
    stack: [],
  };
}

function encodeLiteralString(bytes: Uint8Array): Buffer {
  let out = '(';
  for (const b of bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) out += '\\' + String.fromCharCode(b);
    else if (b === 0x0a) out += '\\n';
    else if (b === 0x0d) out += '\\r';
    else if (b === 0x09) out += '\\t';
    else if (b < 0x20 || b > 0x7e) out += '\\' + b.toString(8).padStart(3, '0');
    else out += String.fromCharCode(b);
  }
  out += ')';
  return Buffer.from(out, 'latin1');
}

function encodeHexString(bytes: Uint8Array): Buffer {
  let out = '<';
  for (const b of bytes) out += b.toString(16).padStart(2, '0').toUpperCase();
  out += '>';
  return Buffer.from(out, 'latin1');
}

function validateSourceRefShape(ref: unknown): asserts ref is TextReplacementSourceRef {
  if (!ref || typeof ref !== 'object') {
    throw new TextReplacementError('SOURCE_REF_INVALID', 'Missing source reference object.', 400);
  }
  const r = ref as Record<string, unknown>;
  if (r.version !== 1) {
    throw new TextReplacementError('SOURCE_REF_INVALID', 'Invalid source reference version.', 400);
  }
  const strFields = ['documentFingerprint', 'pageRefTag', 'streamRefTag', 'originalEncodedHex', 'originalText', 'fontResourceName'];
  for (const key of strFields) {
    if (typeof r[key] !== 'string') {
      throw new TextReplacementError('SOURCE_REF_INVALID', `Source reference field '${key}' must be a string.`, 400);
    }
  }
  if (r.fontRefTag !== undefined && typeof r.fontRefTag !== 'string') {
    throw new TextReplacementError('SOURCE_REF_INVALID', "Source reference field 'fontRefTag' must be a string.", 400);
  }
  if (!/^[0-9a-fA-F]*$/.test(r.originalEncodedHex as string) || (r.originalEncodedHex as string).length % 2 !== 0) {
    throw new TextReplacementError('SOURCE_REF_INVALID', 'Source reference originalEncodedHex is invalid.', 400);
  }
  const intFields = [
    'pageIndex',
    'streamIndex',
    'operatorIndex',
    'operatorTokenStart',
    'operatorTokenEnd',
    'stringTokenStart',
    'stringTokenEnd',
  ];
  for (const key of intFields) {
    if (typeof r[key] !== 'number' || !Number.isInteger(r[key]) || (r[key] as number) < 0) {
      throw new TextReplacementError(
        'SOURCE_REF_INVALID',
        `Source reference field '${key}' must be a non-negative integer.`,
        400,
      );
    }
  }
  if ((r.operatorTokenStart as number) > (r.operatorTokenEnd as number)) {
    throw new TextReplacementError('SOURCE_REF_INVALID', 'Source reference operator token span is inverted.', 400);
  }
  if ((r.stringTokenStart as number) >= (r.stringTokenEnd as number)) {
    throw new TextReplacementError('SOURCE_REF_INVALID', 'Source reference string token span is invalid.', 400);
  }
  if (typeof r.fontSize !== 'number' || !Number.isFinite(r.fontSize) || r.fontSize <= 0) {
    throw new TextReplacementError('SOURCE_REF_INVALID', 'Source reference fontSize must be a positive number.', 400);
  }
  const ts = r.textState as Record<string, unknown> | undefined;
  if (
    !ts ||
    typeof ts !== 'object' ||
    typeof ts.tc !== 'number' ||
    !Number.isFinite(ts.tc) ||
    typeof ts.tw !== 'number' ||
    !Number.isFinite(ts.tw) ||
    typeof ts.tz !== 'number' ||
    !Number.isFinite(ts.tz) ||
    ts.tz <= 0 ||
    typeof ts.ts !== 'number' ||
    !Number.isFinite(ts.ts)
  ) {
    throw new TextReplacementError('SOURCE_REF_INVALID', 'Source reference textState is invalid.', 400);
  }
}

/**
 * Counts how many PDFRef occurrences across the entire indirect object graph point to `targetTag`.
 * Used to determine whether a stream or /Contents array is shared with any other page, XObject, or object.
 */
function countIndirectReferenceUsages(doc: PDFDocument, targetTag: string): number {
  let count = 0;
  const visitedContainers = new Set<PDFObject>();

  const walk = (obj: PDFObject | undefined, depth: number): void => {
    if (!obj || depth > 16) return;
    if (obj instanceof PDFRef) {
      if (obj.tag === targetTag) count += 1;
      return;
    }
    if (obj instanceof PDFDict) {
      if (visitedContainers.has(obj)) return;
      visitedContainers.add(obj);
      for (const [, val] of obj.entries()) {
        walk(val, depth + 1);
      }
      return;
    }
    if (obj instanceof PDFArray) {
      if (visitedContainers.has(obj)) return;
      visitedContainers.add(obj);
      for (let i = 0; i < obj.size(); i += 1) {
        walk(obj.get(i), depth + 1);
      }
      return;
    }
    if (obj instanceof PDFRawStream || obj instanceof PDFStream) {
      walk(obj.dict, depth + 1);
    }
  };

  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    walk(obj, 0);
  }
  return count;
}

export async function inspectGenuineTextReplacements(
  pdfBytes: Uint8Array | Buffer,
  options?: TextReplacementOptions,
): Promise<{ contractVersion: 1; documentFingerprint: string; fingerprint: string; pageCount: number; inspectedPageIndexes: number[]; truncated: boolean; totalOccurrences: number; refs: TextReplacementSourceRef[]; pageRefTags: string[]; }> {
  const limits = resolveLimits(options?.limits);
  const deadlineEpochMs = options?.deadlineEpochMs ?? Date.now() + limits.maxExecutionMs;
  const maxRefsRaw = (options as any)?.maxRefs;
  if (maxRefsRaw !== undefined && (!Number.isInteger(maxRefsRaw) || maxRefsRaw < 1 || maxRefsRaw > 2000)) {
    throw new TextReplacementError('SOURCE_REF_INVALID', 'maxRefs must be an integer between 1 and 2000.', 400);
  }
  const maxRefs = maxRefsRaw === undefined ? Number.POSITIVE_INFINITY : maxRefsRaw;
  assertWithinDeadline(deadlineEpochMs);

  const fingerprint = sha256Hex(pdfBytes);
  const doc = await loadPdfForTextReplacement(pdfBytes, limits);
  assertSupportedDocumentStructure(doc, limits, deadlineEpochMs);

  const pageRefTags = collectPageRefTags(doc);
  let requested: number[];
  if (Array.isArray((options as any)?.pageIndexes)) {
    const raw = (options as any).pageIndexes as unknown[];
    if (raw.length === 0) {
      throw new TextReplacementError('SOURCE_REF_INVALID', 'pageIndexes must contain at least one page index.', 400);
    }
    const normalized = raw.map((n) => Number(n));
    for (const n of normalized) {
      if (!Number.isInteger(n) || n < 0 || n >= doc.getPageCount()) {
        throw new TextReplacementError('SOURCE_REF_INVALID', `Invalid inspection page index: ${String(n)}.`, 400);
      }
    }
    requested = Array.from(new Set(normalized)).sort((a,b)=>a-b);
  } else {
    requested = Array.from({ length: doc.getPageCount() }, (_, i) => i);
  }

  const refs: TextReplacementSourceRef[] = [];
  let totalOccurrences = 0;
  let truncated = false;
  const budget = { totalStreams: 0, totalBytes: 0 };

  for (const pageIndex of requested) {
    assertWithinDeadline(deadlineEpochMs);
    const page = doc.getPage(pageIndex);
    const { streams, pageRefTag } = await readPageStreams(doc, page, pageIndex, limits, budget, deadlineEpochMs);
    const gsState = createInitialGraphicsState();

    for (let streamIndex = 0; streamIndex < streams.length; streamIndex += 1) {
      assertWithinDeadline(deadlineEpochMs);
      const stream = streams[streamIndex];
      const tokens = tokenizeContentStream(stream.bytes, { limits, deadlineEpochMs });
      const occs = scanStreamOccurrences(
        doc,
        pageIndex,
        page,
        pageRefTag,
        streamIndex,
        stream,
        tokens,
        gsState,
        limits,
        deadlineEpochMs,
      );
      for (const occ of occs) {
        totalOccurrences += 1;
        if (refs.length >= maxRefs) { truncated = true; continue; }
        refs.push({
          version: 1,
          documentFingerprint: fingerprint,
          pageIndex: occ.pageIndex,
          pageRefTag: occ.pageRefTag,
          streamRefTag: occ.streamRefTag,
          streamIndex: occ.streamIndex,
          operatorIndex: occ.operatorIndex,
          operatorTokenStart: occ.operatorTokenStart,
          operatorTokenEnd: occ.operatorTokenEnd,
          stringTokenStart: occ.stringTokenStart,
          stringTokenEnd: occ.stringTokenEnd,
          originalEncodedHex: Buffer.from(occ.originalBytes).toString('hex'),
          originalText: occ.originalText,
          fontResourceName: occ.fontResourceName,
          fontRefTag: occ.fontRefTag,
          fontSize: occ.fontSize,
          textState: { ...occ.textState },
        });
      }
    }
  }

  return { contractVersion: 1, documentFingerprint: fingerprint, fingerprint, pageCount: doc.getPageCount(), inspectedPageIndexes: requested, truncated, totalOccurrences, refs, pageRefTags };
}

type PlannedStreamMutation = {
  pageIndex: number;
  streamIndex: number;
  originalStreamRef: PDFRef;
  replacementStreamBytes: Buffer;
  commandCount: number;
};

export async function applyGenuineTextReplacements(
  pdfBytes: Uint8Array | Buffer,
  commands: TextReplacementCommand[],
  options?: TextReplacementOptions,
): Promise<TextReplacementResult> {
  const limits = resolveLimits(options?.limits);
  const deadlineEpochMs = options?.deadlineEpochMs ?? Date.now() + limits.maxExecutionMs;
  assertWithinDeadline(deadlineEpochMs);

  if (!Array.isArray(commands) || commands.length === 0) {
    throw new TextReplacementError('SOURCE_REF_INVALID', 'No genuine text replacement commands provided.', 400);
  }
  if (commands.length > limits.maxReplacementCommands) {
    throw new TextReplacementError('RESOURCE_LIMIT', 'Too many genuine text replacement commands in one request.', 413);
  }

  // Validate command shapes & structural bounds upfront before touching PDF structures
  for (const cmd of commands) {
    if (!cmd || typeof cmd !== 'object') {
      throw new TextReplacementError('SOURCE_REF_INVALID', 'Invalid replacement command.', 400);
    }
    validateSourceRefShape(cmd.sourceRef);
    if (typeof cmd.replacementText !== 'string') {
      throw new TextReplacementError('SOURCE_REF_INVALID', 'Replacement text must be a string.', 400);
    }
    if (cmd.replacementText.length > limits.maxReplacementTextLength) {
      throw new TextReplacementError('RESOURCE_LIMIT', 'Replacement text exceeds maximum supported length.', 413);
    }
  }

  const sourceFingerprint = sha256Hex(pdfBytes);
  const doc = await loadPdfForTextReplacement(pdfBytes, limits);
  assertSupportedDocumentStructure(doc, limits, deadlineEpochMs);
  const pageRefTags = collectPageRefTags(doc);

  const byPage = new Map<number, Map<number, TextReplacementCommand[]>>();
  const seenOperatorTargets = new Set<string>();

  for (const cmd of commands) {
    const ref = cmd.sourceRef;
    if (ref.documentFingerprint !== sourceFingerprint) {
      throw new TextReplacementError('SOURCE_REF_STALE', 'Source reference belongs to a different document.', 409);
    }
    if (ref.pageIndex >= doc.getPageCount()) {
      throw new TextReplacementError('SOURCE_REF_INVALID', 'Source reference page index is out of range.', 400);
    }
    if (ref.pageRefTag !== pageRefTags[ref.pageIndex]) {
      throw new TextReplacementError('SOURCE_REF_STALE', 'Source reference page identity is stale.', 409);
    }

    const opKey = `${ref.pageIndex}::${ref.streamIndex}::${ref.operatorIndex}`;
    if (seenOperatorTargets.has(opKey)) {
      throw new TextReplacementError(
        'AMBIGUOUS_MATCH',
        'Multiple replacement commands target the same Tj operator.',
        409,
      );
    }
    seenOperatorTargets.add(opKey);

    let streamMap = byPage.get(ref.pageIndex);
    if (!streamMap) {
      streamMap = new Map<number, TextReplacementCommand[]>();
      byPage.set(ref.pageIndex, streamMap);
    }
    const list = streamMap.get(ref.streamIndex) ?? [];
    list.push(cmd);
    streamMap.set(ref.streamIndex, list);
  }

  // ---------------------------------------------------------------------------
  // Phase 1: Pure Validation & Stream Planning (ZERO mutations to `doc`!)
  // ---------------------------------------------------------------------------
  const plannedMutations: PlannedStreamMutation[] = [];
  const budget = { totalStreams: 0, totalBytes: 0 };

  for (const [pageIndex, streamMap] of byPage.entries()) {
    assertWithinDeadline(deadlineEpochMs);
    const page = doc.getPage(pageIndex);
    const { streams, pageRefTag } = await readPageStreams(doc, page, pageIndex, limits, budget, deadlineEpochMs);

    for (const reqStreamIndex of streamMap.keys()) {
      if (reqStreamIndex < 0 || reqStreamIndex >= streams.length) {
        throw new TextReplacementError('SOURCE_REF_INVALID', 'Source reference stream index is out of range.', 400);
      }
    }

    // Scan all streams on the page in order so graphics/text state across multi-stream pages stays exact
    const gsState = createInitialGraphicsState();
    const pageStreamScans: Array<{ tokens: Token[]; occs: TjOccurrence[] }> = [];
    for (let sIdx = 0; sIdx < streams.length; sIdx += 1) {
      assertWithinDeadline(deadlineEpochMs);
      const stream = streams[sIdx];
      const tokens = tokenizeContentStream(stream.bytes, { limits, deadlineEpochMs });
      const occs = scanStreamOccurrences(
        doc,
        pageIndex,
        page,
        pageRefTag,
        sIdx,
        stream,
        tokens,
        gsState,
        limits,
        deadlineEpochMs,
      );
      pageStreamScans.push({ tokens, occs });
    }

    for (const [streamIndex, cmds] of streamMap.entries()) {
      const stream = streams[streamIndex];
      if (!stream.ref) {
        throw new TextReplacementError(
          'UNSUPPORTED_PDF',
          'Direct/inline page content streams without an indirect reference are not supported.',
          422,
        );
      }

      const { tokens, occs } = pageStreamScans[streamIndex];
      const spans: Array<{ start: number; end: number; replacementEncoded: Buffer }> = [];

      for (const cmd of cmds) {
        const ref = cmd.sourceRef;
        if (ref.streamRefTag !== stream.tag) {
          throw new TextReplacementError('SOURCE_REF_STALE', 'Source reference stream identity is stale.', 409);
        }

        const token = tokens.find(
          (t) =>
            (t.type === 'literal' || t.type === 'hex') &&
            t.start === ref.stringTokenStart &&
            t.end === ref.stringTokenEnd,
        );
        if (!token || (token.type !== 'literal' && token.type !== 'hex')) {
          throw new TextReplacementError('SOURCE_REF_STALE', 'Source reference token span no longer matches.', 409);
        }

        if (ref.originalEncodedHex.toLowerCase() !== Buffer.from(token.value).toString('hex').toLowerCase()) {
          throw new TextReplacementError('SOURCE_REF_STALE', 'Source reference encoded text fingerprint mismatch.', 409);
        }

        const occ = occs.find(
          (o) =>
            o.operatorIndex === ref.operatorIndex &&
            o.operatorTokenStart === ref.operatorTokenStart &&
            o.operatorTokenEnd === ref.operatorTokenEnd &&
            o.stringTokenStart === ref.stringTokenStart &&
            o.stringTokenEnd === ref.stringTokenEnd,
        );
        if (!occ) {
          throw new TextReplacementError('SOURCE_REF_STALE', 'Source reference operator location mismatch.', 409);
        }

        if (
          occ.originalText !== ref.originalText ||
          occ.fontResourceName !== ref.fontResourceName ||
          (ref.fontRefTag !== undefined && occ.fontRefTag !== ref.fontRefTag) ||
          Math.abs(occ.fontSize - ref.fontSize) > 1e-6 ||
          Math.abs(occ.textState.tc - ref.textState.tc) > 1e-6 ||
          Math.abs(occ.textState.tw - ref.textState.tw) > 1e-6 ||
          Math.abs(occ.textState.tz - ref.textState.tz) > 1e-6 ||
          Math.abs(occ.textState.ts - ref.textState.ts) > 1e-6
        ) {
          throw new TextReplacementError('SOURCE_REF_STALE', 'Source reference semantic or font-state mismatch.', 409);
        }

        const fontInfo = resolveFontInfo(doc, page, occ.fontResourceName);
        const replacementBytes = encodeTextForFont(cmd.replacementText, fontInfo, limits.maxReplacementTextLength);

        const origAdvancePt = computeEffectiveAdvancePt(
          occ.originalBytes,
          fontInfo,
          occ.fontSize,
          occ.textState.tc,
          occ.textState.tw,
          occ.textState.tz,
        );
        const newAdvancePt = computeEffectiveAdvancePt(
          replacementBytes,
          fontInfo,
          occ.fontSize,
          occ.textState.tc,
          occ.textState.tw,
          occ.textState.tz,
        );
        const advanceDiffPt = Math.abs(origAdvancePt - newAdvancePt);
        const advanceTolerancePt = Math.max(1e-3, occ.fontSize * 1e-4);
        if (advanceDiffPt > advanceTolerancePt) {
          throw new TextReplacementError(
            'UNSAFE_LAYOUT',
            `Replacement advance width differs by ${advanceDiffPt.toFixed(4)}pt; only equal-effective-advance replacements are supported in D010A.`,
            422,
          );
        }

        const replacementEncoded =
          token.type === 'hex' ? encodeHexString(replacementBytes) : encodeLiteralString(replacementBytes);
        spans.push({ start: token.start, end: token.end, replacementEncoded });
      }

      spans.sort((a, b) => a.start - b.start);
      for (let i = 1; i < spans.length; i += 1) {
        if (spans[i].start < spans[i - 1].end) {
          throw new TextReplacementError('AMBIGUOUS_MATCH', 'Overlapping replacement spans are not supported.', 409);
        }
      }

      const before = Buffer.from(stream.bytes);
      const segments: Buffer[] = [];
      let cursor = 0;
      for (const sp of spans) {
        segments.push(before.subarray(cursor, sp.start), sp.replacementEncoded);
        cursor = sp.end;
      }
      segments.push(before.subarray(cursor));
      const newDecodedBytes = Buffer.concat(segments);

      if (newDecodedBytes.byteLength > limits.maxDecodedStreamBytes) {
        throw new TextReplacementError(
          'RESOURCE_LIMIT',
          'Rewritten content stream exceeds maximum supported decoded size.',
          413,
        );
      }

      plannedMutations.push({
        pageIndex,
        streamIndex,
        originalStreamRef: stream.ref,
        replacementStreamBytes: newDecodedBytes,
        commandCount: spans.length,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 2: Atomic Commit with Full Copy-on-Write Isolation
  // ---------------------------------------------------------------------------
  let applied = 0;
  for (const plan of plannedMutations) {
    assertWithinDeadline(deadlineEpochMs);
    const page = doc.getPage(plan.pageIndex);
    const rawContents = page.node.get(PDFName.of('Contents'));
    if (!rawContents) {
      throw new TextReplacementError('SOURCE_REF_STALE', 'Target page no longer has a Contents entry.', 409);
    }

    const streamRefUsages = countIndirectReferenceUsages(doc, plan.originalStreamRef.tag);
    const contentsArrayRefUsages =
      rawContents instanceof PDFRef && rawContents.tag !== plan.originalStreamRef.tag
        ? countIndirectReferenceUsages(doc, rawContents.tag)
        : 0;
    const requiresCopyOnWrite = streamRefUsages > 1 || contentsArrayRefUsages > 1;

    const encodedStream = doc.context.flateStream(plan.replacementStreamBytes);

    if (!requiresCopyOnWrite) {
      doc.context.assign(plan.originalStreamRef, encodedStream);
    } else {
      const isolatedStreamRef = doc.context.register(encodedStream);
      if (rawContents instanceof PDFRef && rawContents.tag === plan.originalStreamRef.tag) {
        page.node.set(PDFName.of('Contents'), isolatedStreamRef);
      } else {
        const resolvedArr = rawContents instanceof PDFRef ? doc.context.lookup(rawContents) : rawContents;
        if (!(resolvedArr instanceof PDFArray)) {
          throw new TextReplacementError(
            'UNSUPPORTED_PDF',
            'Unsupported page /Contents structure for shared-stream copy-on-write.',
          );
        }
        if (plan.streamIndex < 0 || plan.streamIndex >= resolvedArr.size()) {
          throw new TextReplacementError('SOURCE_REF_STALE', 'Target stream slot out of bounds for copy-on-write.', 409);
        }
        const targetEntry = resolvedArr.get(plan.streamIndex);
        if (!(targetEntry instanceof PDFRef) || targetEntry.tag !== plan.originalStreamRef.tag) {
          throw new TextReplacementError('SOURCE_REF_STALE', 'Target stream slot reference mismatch.', 409);
        }
        // Always clone the PDFArray onto the target page dictionary so shared indirect /Contents arrays never leak!
        const clonedItems: PDFObject[] = [];
        for (let i = 0; i < resolvedArr.size(); i += 1) {
          clonedItems.push(i === plan.streamIndex ? isolatedStreamRef : resolvedArr.get(i));
        }
        page.node.set(PDFName.of('Contents'), doc.context.obj(clonedItems));
      }
    }

    applied += plan.commandCount;
  }

  assertWithinDeadline(deadlineEpochMs);
  const saved = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  const resultBytes = Buffer.from(saved);
  const inspected = await inspectGenuineTextReplacements(resultBytes, { limits, deadlineEpochMs });
  return { bytes: resultBytes, applied, refs: inspected.refs };
}
