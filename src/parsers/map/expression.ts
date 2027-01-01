export type ExprValue = number | string;

export interface ExprEnv {
  distance: number;
  variables: Map<string, ExprValue>;
  /** Optional deterministic RNG returning [0, 1) for `rand()` */
  rng?: () => number;
}

/**
 * Computes a deterministic 32-bit FNV-1a hash seed from a string.
 */
export function hashStringSeed(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Mulberry32 deterministic PRNG returning values in [0, 1).
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type TokKind = 'num' | 'str' | 'var' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma';

interface ExprTok {
  kind: TokKind;
  value: string;
}

function tokenizeExpr(src: string): ExprTok[] {
  const tokens: ExprTok[] = [];
  let i = 0;
  const len = src.length;

  while (i < len) {
    const ch = src[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let str = '';
      while (i < len && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < len && (src[i + 1] === quote || src[i + 1] === '\\')) {
          str += src[i + 1]!;
          i += 2;
          continue;
        }
        str += src[i]!;
        i += 1;
      }
      if (i < len && src[i] === quote) i += 1;
      tokens.push({ kind: 'str', value: str });
      continue;
    }

    if (ch === '$') {
      let end = i + 1;
      // Support Unicode / Japanese BVE variable names (e.g. $距離, $速度) in addition to ASCII
      while (end < len && !/[\s()+\-*/%,;'"#$=]/.test(src[end]!)) end += 1;
      tokens.push({ kind: 'var', value: src.slice(i + 1, end).toLowerCase() });
      i = end;
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < len && /[0-9]/.test(src[i + 1]!))) {
      let end = i;
      while (end < len && /[0-9]/.test(src[end]!)) end += 1;
      if (end < len && src[end] === '.') {
        end += 1;
        while (end < len && /[0-9]/.test(src[end]!)) end += 1;
      }
      if (end < len && (src[end] === 'e' || src[end] === 'E')) {
        end += 1;
        if (end < len && (src[end] === '+' || src[end] === '-')) end += 1;
        while (end < len && /[0-9]/.test(src[end]!)) end += 1;
      }
      tokens.push({ kind: 'num', value: src.slice(i, end) });
      i = end;
      continue;
    }

    if (/[a-zA-Z_]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[a-zA-Z0-9_]/.test(src[end]!)) end += 1;
      tokens.push({ kind: 'ident', value: src.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',' });
      i += 1;
      continue;
    }
    if ('+-*/%'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }

    // Skip unknown character gracefully
    i += 1;
  }

  return tokens;
}

function toNum(v: ExprValue): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function evalMathFn(name: string, args: number[], rng?: () => number): number {
  const a0 = args[0] ?? 0;
  const a1 = args[1] ?? 0;
  switch (name.toLowerCase()) {
    case 'abs':
      return Math.abs(a0);
    case 'atan2':
      return Math.atan2(a0, a1);
    case 'ceil':
      return Math.ceil(a0);
    case 'cos':
      return Math.cos(a0);
    case 'exp':
      return Math.exp(a0);
    case 'floor':
      return Math.floor(a0);
    case 'log':
      return a0 > 0 ? Math.log(a0) : 0;
    case 'pow':
      return Math.pow(a0, a1);
    case 'rand': {
      const r = rng ? rng() : Math.random();
      return args.length > 0 ? r * a0 : r;
    }
    case 'sin':
      return Math.sin(a0);
    case 'sqrt':
      return a0 >= 0 ? Math.sqrt(a0) : 0;
    case 'tan':
      return Math.tan(a0);
    default:
      return 0;
  }
}

/**
 * Evaluates a BVE Map 2.02 expression (numbers, strings, $variables, `distance`, arithmetic, math functions).
 */
export function evaluateMapExpr(src: string, env: ExprEnv): ExprValue {
  const trimmed = src.trim();
  if (!trimmed) return 0;

  const tokens = tokenizeExpr(trimmed);
  if (tokens.length === 0) return 0;

  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseAddSub(): ExprValue {
    let left = parseMulDiv();
    while (peek()?.kind === 'op' && (peek()!.value === '+' || peek()!.value === '-')) {
      const op = next()!.value;
      const right = parseMulDiv();
      if (op === '+') {
        if (typeof left === 'string' || typeof right === 'string') {
          left = String(left) + String(right);
        } else {
          left = left + right;
        }
      } else {
        left = toNum(left) - toNum(right);
      }
    }
    return left;
  }

  function parseMulDiv(): ExprValue {
    let left = parseUnary();
    while (
      peek()?.kind === 'op' &&
      (peek()!.value === '*' || peek()!.value === '/' || peek()!.value === '%')
    ) {
      const op = next()!.value;
      const right = parseUnary();
      const l = toNum(left);
      const r = toNum(right);
      if (op === '*') left = l * r;
      else if (op === '/') left = r === 0 ? 0 : l / r;
      else left = r === 0 ? 0 : l % r;
    }
    return left;
  }

  function parseUnary(): ExprValue {
    if (peek()?.kind === 'op' && (peek()!.value === '+' || peek()!.value === '-')) {
      const op = next()!.value;
      const val = parseUnary();
      return op === '-' ? -toNum(val) : toNum(val);
    }
    return parsePrimary();
  }

  function parsePrimary(): ExprValue {
    const tok = peek();
    if (!tok) return 0;

    if (tok.kind === 'num') {
      next();
      return Number(tok.value);
    }
    if (tok.kind === 'str') {
      next();
      return tok.value;
    }
    if (tok.kind === 'var') {
      next();
      return env.variables.get(tok.value) ?? 0;
    }
    if (tok.kind === 'lparen') {
      next();
      const val = parseAddSub();
      if (peek()?.kind === 'rparen') next();
      return val;
    }
    if (tok.kind === 'ident') {
      next();
      const lower = tok.value.toLowerCase();
      if (peek()?.kind === 'lparen') {
        next();
        const args: number[] = [];
        while (peek() && peek()!.kind !== 'rparen') {
          args.push(toNum(parseAddSub()));
          if (peek()?.kind === 'comma') next();
          else break;
        }
        if (peek()?.kind === 'rparen') next();
        return evalMathFn(lower, args, env.rng);
      }
      if (lower === 'distance') return env.distance;
      if (lower === 'pi') return Math.PI;
      if (lower === 'null') return '';
      return tok.value;
    }

    next();
    return 0;
  }

  return parseAddSub();
}

/** Returns true iff `str[quoteIdx]` is preceded by an odd number of backslashes. */
export function isEscapedQuote(str: string, quoteIdx: number): boolean {
  let backslashes = 0;
  for (let j = quoteIdx - 1; j >= 0 && str[j] === '\\'; j--) {
    backslashes += 1;
  }
  return (backslashes & 1) === 1;
}

/**
 * Splits a comma-separated argument list while respecting quotes and nested parentheses.
 */
export function splitMapArgs(argsRaw: string): string[] {
  const result: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | null = null;

  for (let i = 0; i < argsRaw.length; i++) {
    const ch = argsRaw[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && !isEscapedQuote(argsRaw, i)) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === ',' && depth === 0) {
      result.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0 || result.length > 0) {
    result.push(current.trim());
  }
  return result;
}
