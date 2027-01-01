/**
 * BVE Trainsim 5/6 text encoding decoder.
 * Respects `:encoding` suffix on line 1 (e.g. `BveTs Map 2.02:shift_jis` or `BveTs Scenario 2.00 : UTF-8`).
 * When omitted, tries strict UTF-8 first and falls back to Shift_JIS (CP932).
 */

export interface DecodedTextResult {
  text: string;
  encoding: string;
  headerEncoding: string | null;
  hadFallback: boolean;
}

const ENCODING_ALIASES: Record<string, string> = {
  'utf-8': 'utf-8',
  utf8: 'utf-8',
  shift_jis: 'shift_jis',
  'shift-jis': 'shift_jis',
  sjis: 'shift_jis',
  ms932: 'shift_jis',
  'windows-31j': 'shift_jis',
  cp932: 'shift_jis',
  'iso-8859-1': 'iso-8859-1',
  iso_8859_1: 'iso-8859-1',
  'iso-2022-jp': 'iso-2022-jp',
  'euc-jp': 'euc-jp',
  'utf-16': 'utf-16le',
  'utf-16le': 'utf-16le',
  'utf-16be': 'utf-16be',
};

export function normalizeEncodingLabel(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/_/g, '-');
  return ENCODING_ALIASES[cleaned] ?? ENCODING_ALIASES[raw.trim().toLowerCase()] ?? cleaned;
}

function peekFirstLineAscii(bytes: Uint8Array): string {
  let start = 0;
  // Skip UTF-8 BOM if present
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  }
  const limit = Math.min(bytes.length, start + 160);
  let out = '';
  for (let i = start; i < limit; i++) {
    const b = bytes[i]!;
    if (b === 0x0a || b === 0x0d) break;
    if (b >= 0x20 && b <= 0x7e) {
      out += String.fromCharCode(b);
    }
  }
  return out.trim();
}

export function extractHeaderEncoding(firstLine: string): string | null {
  // Official BVE 5/6 headers forbid spaces around `:`, but community files often include them
  // (e.g. `BveTs Scenario 2.00 : UTF-8`). Allow optional whitespace around `:`.
  const match = /^bvets\s+[^:]+\s*:\s*([a-zA-Z0-9._-]+)\s*$/i.exec(firstLine);
  if (!match?.[1]) return null;
  return normalizeEncodingLabel(match[1]);
}

export function decodeBveText(bytes: Uint8Array): DecodedTextResult {
  // Check UTF-16 BOMs first
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return {
      text: new TextDecoder('utf-16le').decode(bytes),
      encoding: 'utf-16le',
      headerEncoding: null,
      hadFallback: false,
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return {
      text: new TextDecoder('utf-16be').decode(bytes),
      encoding: 'utf-16be',
      headerEncoding: null,
      hadFallback: false,
    };
  }

  const firstLine = peekFirstLineAscii(bytes);
  const headerEncoding = extractHeaderEncoding(firstLine);

  // Check UTF-8 BOM before trusting header encoding (prevents mojibake when re-saved as UTF-8 BOM with stale `:shift_jis`)
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return {
      text: new TextDecoder('utf-8').decode(bytes),
      encoding: 'utf-8',
      headerEncoding,
      hadFallback: headerEncoding !== null && headerEncoding !== 'utf-8',
    };
  }

  if (headerEncoding) {
    try {
      const text = new TextDecoder(headerEncoding, { fatal: true }).decode(bytes);
      return { text, encoding: headerEncoding, headerEncoding, hadFallback: false };
    } catch {
      // Stale header encoding (e.g. re-saved as UTF-8 with `:shift_jis` header) or unknown label:
      // try strict UTF-8 first, then fall back to non-fatal headerEncoding / Shift_JIS.
      try {
        const utf8Text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return { text: utf8Text, encoding: 'utf-8', headerEncoding, hadFallback: true };
      } catch {
        try {
          const text = new TextDecoder(headerEncoding).decode(bytes);
          return { text, encoding: headerEncoding, headerEncoding, hadFallback: true };
        } catch {
          // Fall through to Shift_JIS fallback
        }
      }
    }
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text, encoding: 'utf-8', headerEncoding, hadFallback: false };
  } catch {
    const text = new TextDecoder('shift_jis').decode(bytes);
    return { text, encoding: 'shift_jis', headerEncoding, hadFallback: true };
  }
}
