export type XTokenKind = 'ident' | 'number' | 'string' | 'uuid' | 'lbrace' | 'rbrace' | 'semi' | 'comma';

export interface XToken {
  kind: XTokenKind;
  value: string;
  numValue?: number;
  line: number;
}

export interface DecodedXText {
  text: string;
  encoding: 'utf-8' | 'shift_jis';
}

export function decodeDirectXBytes(bytes: Uint8Array): DecodedXText {
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    return { text: utf8.decode(bytes), encoding: 'utf-8' };
  } catch {
    const sjis = new TextDecoder('shift_jis');
    return { text: sjis.decode(bytes), encoding: 'shift_jis' };
  }
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === '_' || code >= 0x80;
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    ch === '_' ||
    ch === '-' ||
    code >= 0x80
  );
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

/**
 * Tokenizes the body of a text-format DirectX .x file (after the 16-byte `xof ...` header).
 */
export function tokenizeDirectX(source: string): XToken[] {
  const tokens: XToken[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;

  while (i < len) {
    const ch = source[i]!;

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }

    // Comments: # ... or // ...
    if (ch === '#' || (ch === '/' && source[i + 1] === '/')) {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    // Punctuation
    if (ch === '{') {
      tokens.push({ kind: 'lbrace', value: '{', line });
      i += 1;
      continue;
    }
    if (ch === '}') {
      tokens.push({ kind: 'rbrace', value: '}', line });
      i += 1;
      continue;
    }
    if (ch === ';') {
      tokens.push({ kind: 'semi', value: ';', line });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',', line });
      i += 1;
      continue;
    }

    // UUID <xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx>
    if (ch === '<') {
      const start = i + 1;
      i += 1;
      while (i < len && source[i] !== '>' && source[i] !== '\n') i += 1;
      const value = source.slice(start, i);
      if (i < len && source[i] === '>') i += 1;
      tokens.push({ kind: 'uuid', value, line });
      continue;
    }

    // Quoted string
    if (ch === '"') {
      i += 1;
      let str = '';
      while (i < len && source[i] !== '"') {
        const c = source[i]!;
        if (c === '\\' && i + 1 < len) {
          const next = source[i + 1]!;
          if (next === '\\' || next === '"') {
            str += next;
            i += 2;
            continue;
          }
          // Preserve single backslash for non-escaped Windows paths in sloppy exports
          str += c;
          i += 1;
          continue;
        }
        if (c === '\n') line += 1;
        str += c;
        i += 1;
      }
      if (i < len && source[i] === '"') i += 1;
      tokens.push({ kind: 'string', value: str, line });
      continue;
    }

    // Number (including leading sign, decimal point, and scientific notation)
    if (
      isDigit(ch) ||
      ((ch === '-' || ch === '+') &&
        i + 1 < len &&
        (isDigit(source[i + 1]!) || source[i + 1] === '.')) ||
      (ch === '.' && i + 1 < len && isDigit(source[i + 1]!))
    ) {
      const start = i;
      if (ch === '-' || ch === '+') i += 1;
      while (i < len && isDigit(source[i]!)) i += 1;
      if (i < len && source[i] === '.') {
        i += 1;
        // Handle degenerate Windows float output like -1.#IND00 or 1.#QNAN
        if (i < len && source[i] === '#') {
          while (i < len && !' ;,\r\n{}'.includes(source[i]!)) i += 1;
          tokens.push({ kind: 'number', value: source.slice(start, i), numValue: 0, line });
          continue;
        }
        while (i < len && isDigit(source[i]!)) i += 1;
      }
      if (i < len && (source[i] === 'e' || source[i] === 'E')) {
        i += 1;
        if (i < len && (source[i] === '+' || source[i] === '-')) i += 1;
        while (i < len && isDigit(source[i]!)) i += 1;
      }
      const raw = source.slice(start, i);
      const parsed = Number(raw);
      tokens.push({
        kind: 'number',
        value: raw,
        numValue: Number.isFinite(parsed) ? parsed : 0,
        line,
      });
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i]!)) i += 1;
      tokens.push({ kind: 'ident', value: source.slice(start, i), line });
      continue;
    }

    // Skip any unexpected stray character gracefully
    i += 1;
  }

  return tokens;
}
