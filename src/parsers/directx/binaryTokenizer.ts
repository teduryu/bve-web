import { inflateSync } from 'fflate';
import type { XToken } from './tokenizer.ts';

// Microsoft DirectX Binary .x Token IDs
const TOKEN_NAME = 1;
const TOKEN_STRING = 2;
const TOKEN_INTEGER = 3;
const TOKEN_GUID = 5;
const TOKEN_INTEGER_LIST = 6;
const TOKEN_FLOAT_LIST = 7;

const TOKEN_OBRACE = 10;
const TOKEN_CBRACE = 11;
const TOKEN_OPAREN = 12;
const TOKEN_CPAREN = 13;
const TOKEN_OBRACKET = 14;
const TOKEN_CBRACKET = 15;
const TOKEN_OANGLE = 16;
const TOKEN_CANGLE = 17;
const TOKEN_DOT = 18;
const TOKEN_COMMA = 19;
const TOKEN_SEMICOLON = 20;

const TOKEN_TEMPLATE = 31;
const KEYWORD_NAMES: Readonly<Record<number, string>> = {
  31: 'template',
  40: 'WORD',
  41: 'DWORD',
  42: 'FLOAT',
  43: 'DOUBLE',
  44: 'CHAR',
  45: 'UCHAR',
  46: 'SWORD',
  47: 'SDWORD',
  48: 'VOID',
  49: 'LPSTR',
  50: 'UNICODE',
  51: 'CSTRING',
  52: 'array',
};

const utf8StrictDecoder = new TextDecoder('utf-8', { fatal: true });
const sjisDecoder = new TextDecoder('shift_jis');

const MSZIP_DICT_SIZE = 32768;

/**
 * Decodes DirectX binary `.x` strings (texture filenames, frame/mesh names).
 * Tries strict UTF-8 first and falls back to Shift_JIS (CP932) for Japanese BVE add-ons.
 */
export function decodeDirectXBinaryString(bytes: Uint8Array): string {
  try {
    return utf8StrictDecoder.decode(bytes);
  } catch {
    return sjisDecoder.decode(bytes);
  }
}

/**
 * Decompresses the MSZIP payload following the 16-byte `xof 0303tzip0032` / `bzip0032` header.
 * DirectX MSZIP layout:
 * - Optional 2-byte or 4-byte header prefix
 * - Repeated blocks: [2-byte uncompressedLen][2-byte compressedLen]['C','K'][raw deflate bytes]
 * Maintains the 32KB sliding dictionary across consecutive CK blocks (R-09).
 */
export function decompressDirectXMszip(payload: Uint8Array): Uint8Array {
  if (payload.length < 8) {
    throw new Error('DirectX MSZIP payload too short.');
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const chunks: Uint8Array[] = [];
  let offset = 0;

  // Detect optional 4-byte uncompressed size prefix (DirectX .x MSZIP starts with 4-byte total size + 2-byte unknown)
  if (
    payload.length >= 10 &&
    payload[6] === 0x43 && // 'C'
    payload[7] === 0x4b // 'K'
  ) {
    offset = 2; // 2-byte header, then [2-byte uncomp][2-byte comp]['CK']
  } else if (
    payload.length >= 12 &&
    payload[8] === 0x43 &&
    payload[9] === 0x4b
  ) {
    offset = 4; // 4-byte total size, then [2-byte uncomp][2-byte comp]['CK']
  } else if (payload[4] === 0x43 && payload[5] === 0x4b) {
    offset = 0;
  }

  // Rolling 32KB sliding dictionary shared between consecutive MSZIP blocks
  let prevDict: Uint8Array | undefined;

  while (offset + 6 <= payload.length) {
    const compLen = view.getUint16(offset + 2, true);
    const sig0 = payload[offset + 4];
    const sig1 = payload[offset + 5];
    if (sig0 !== 0x43 || sig1 !== 0x4b) {
      // Allow trailing zero padding, but reject corrupt non-zero data after valid blocks
      let hasNonZero = false;
      for (let i = offset; i < payload.length; i++) {
        if (payload[i] !== 0) {
          hasNonZero = true;
          break;
        }
      }
      if (hasNonZero) {
        throw new Error(`DirectX MSZIP stream corrupted at offset ${offset}: expected CK block header.`);
      }
      break;
    }
    const dataStart = offset + 6;
    const deflateLen = Math.max(0, compLen - 2);
    const dataEnd = Math.min(payload.length, dataStart + deflateLen);
    const compressed = payload.subarray(dataStart, dataEnd);
    const inflated = inflateSync(compressed, prevDict ? { dictionary: prevDict } : undefined);
    chunks.push(inflated);

    // Update 32KB sliding dictionary with the tail of previous dict + newly inflated block
    if (inflated.length >= MSZIP_DICT_SIZE) {
      prevDict = inflated.subarray(inflated.length - MSZIP_DICT_SIZE);
    } else if (prevDict) {
      const keep = Math.min(prevDict.length, MSZIP_DICT_SIZE - inflated.length);
      const nextDict = new Uint8Array(keep + inflated.length);
      nextDict.set(prevDict.subarray(prevDict.length - keep), 0);
      nextDict.set(inflated, keep);
      prevDict = nextDict;
    } else {
      prevDict = inflated;
    }

    offset = dataStart + deflateLen;
  }

  if (chunks.length === 0) {
    throw new Error('DirectX MSZIP decompression failed: no valid CK deflate blocks found.');
  }

  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/**
 * Tokenizes the binary body of a DirectX `.x` file (`bin 0032` or `bin 0064`)
 * into the exact same `XToken[]` stream used by the text `.x` parser.
 */
export function tokenizeDirectXBinary(
  body: Uint8Array,
  floatBits: 32 | 64,
  warnings?: string[],
): XToken[] {
  const tokens: XToken[] = [];
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let offset = 0;
  let tokenIndex = 0;

  const ensure = (n: number): boolean => offset + n <= body.length;

  while (ensure(2)) {
    const tokId = view.getUint16(offset, true);
    offset += 2;
    tokenIndex += 1;

    if (tokId === TOKEN_NAME) {
      if (!ensure(4)) break;
      const len = view.getUint32(offset, true);
      offset += 4;
      if (!ensure(len)) break;
      const str = decodeDirectXBinaryString(body.subarray(offset, offset + len));
      offset += len;
      tokens.push({ kind: 'ident', value: str, line: tokenIndex });
    } else if (tokId === TOKEN_STRING) {
      if (!ensure(4)) break;
      const len = view.getUint32(offset, true);
      offset += 4;
      if (!ensure(len)) break;
      const str = decodeDirectXBinaryString(body.subarray(offset, offset + len));
      offset += len;
      tokens.push({ kind: 'string', value: str, line: tokenIndex });
      // Binary TOKEN_STRING is normally followed by a 2-byte terminator token (TOKEN_SEMICOLON or TOKEN_COMMA);
      // peek first so a following TOKEN_CBRACE or other token is never consumed and desynchronized.
      if (ensure(2)) {
        const term = view.getUint16(offset, true);
        if (term === TOKEN_COMMA) {
          offset += 2;
          tokens.push({ kind: 'comma', value: ',', line: tokenIndex });
        } else if (term === TOKEN_SEMICOLON) {
          offset += 2;
          tokens.push({ kind: 'semi', value: ';', line: tokenIndex });
        }
      }
    } else if (tokId === TOKEN_INTEGER) {
      if (!ensure(4)) break;
      const val = view.getInt32(offset, true);
      offset += 4;
      tokens.push({ kind: 'number', value: String(val), numValue: val, line: tokenIndex });
    } else if (tokId === TOKEN_GUID) {
      if (!ensure(16)) break;
      const d1 = view.getUint32(offset, true).toString(16).padStart(8, '0');
      const d2 = view.getUint16(offset + 4, true).toString(16).padStart(4, '0');
      const d3 = view.getUint16(offset + 6, true).toString(16).padStart(4, '0');
      let d4 = '';
      for (let i = 8; i < 16; i++) {
        d4 += body[offset + i]!.toString(16).padStart(2, '0');
      }
      offset += 16;
      tokens.push({
        kind: 'uuid',
        value: `${d1}-${d2}-${d3}-${d4.slice(0, 4)}-${d4.slice(4)}`,
        line: tokenIndex,
      });
    } else if (tokId === TOKEN_INTEGER_LIST) {
      if (!ensure(4)) break;
      const count = view.getUint32(offset, true);
      offset += 4;
      for (let i = 0; i < count && ensure(4); i++) {
        const val = view.getInt32(offset, true);
        offset += 4;
        tokens.push({ kind: 'number', value: String(val), numValue: val, line: tokenIndex });
      }
    } else if (tokId === TOKEN_FLOAT_LIST) {
      if (!ensure(4)) break;
      const count = view.getUint32(offset, true);
      offset += 4;
      const stride = floatBits === 64 ? 8 : 4;
      for (let i = 0; i < count && ensure(stride); i++) {
        const val =
          floatBits === 64 ? view.getFloat64(offset, true) : view.getFloat32(offset, true);
        offset += stride;
        tokens.push({ kind: 'number', value: String(val), numValue: val, line: tokenIndex });
      }
    } else if (tokId === TOKEN_OBRACE) {
      tokens.push({ kind: 'lbrace', value: '{', line: tokenIndex });
    } else if (tokId === TOKEN_CBRACE) {
      tokens.push({ kind: 'rbrace', value: '}', line: tokenIndex });
    } else if (tokId === TOKEN_COMMA) {
      tokens.push({ kind: 'comma', value: ',', line: tokenIndex });
    } else if (tokId === TOKEN_SEMICOLON) {
      tokens.push({ kind: 'semi', value: ';', line: tokenIndex });
    } else if (tokId === TOKEN_TEMPLATE || tokId in KEYWORD_NAMES) {
      tokens.push({ kind: 'ident', value: KEYWORD_NAMES[tokId] ?? 'kw', line: tokenIndex });
    } else if (
      tokId === TOKEN_OPAREN ||
      tokId === TOKEN_CPAREN ||
      tokId === TOKEN_OBRACKET ||
      tokId === TOKEN_CBRACKET ||
      tokId === TOKEN_OANGLE ||
      tokId === TOKEN_CANGLE ||
      tokId === TOKEN_DOT
    ) {
      // Structural punctuation inside template definitions (skipped safely by parser)
      continue;
    } else {
      warnings?.push(
        `Unknown binary DirectX .x token 0x${tokId.toString(16).padStart(4, '0')} at offset ${offset - 2}; stopping binary tokenization.`,
      );
      break;
    }
  }

  return tokens;
}
