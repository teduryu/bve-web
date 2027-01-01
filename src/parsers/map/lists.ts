import { normalizeEncodingLabel, resolveRelativePath } from '../../vfs/index.ts';
import type {
  AiTrainCar,
  AiTrainSound3D,
  BveFileHeader,
  SignalAspectListEntry,
  StationListEntry,
  StructureListEntry,
} from './types.ts';

/**
 * Parses a BVE file header line such as `BveTs Map 2.02:shift_jis` or `BveTs Structure List 1.00`.
 * Returns `null` if the line is not a recognized BVE header.
 */
export function parseBveHeaderLine(line: string): BveFileHeader | null {
  const cleaned = line.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return null;
  const match = /^bvets\s+([a-z0-9\s]+?)\s+(\d+(?:\.\d+)*)(?:\s*:\s*([a-zA-Z0-9._-]+))?\s*$/i.exec(
    cleaned,
  );
  if (!match?.[1] || !match[2]) return null;
  return {
    kind: match[1].trim().replace(/\s+/g, ' ').toLowerCase(),
    version: match[2],
    encoding: match[3] ? normalizeEncodingLabel(match[3]) : null,
    raw: cleaned,
  };
}

/**
 * Returns `1` when line 0 is a `BveTs ...` header line (and should be skipped for data parsing),
 * or `0` when the file omits a header line so line 0 is not silently dropped.
 */
export function getDataStartLineIndex(lines: string[]): number {
  const first = (lines[0] ?? '').replace(/^\uFEFF/, '').trim();
  if (!first) return 0;
  return /^bvets\b/i.test(first) ? 1 : 0;
}

function stripListComment(line: string, stripSemi = false): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' || (stripSemi && ch === ';')) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitCsvRow(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuote && line[i + 1] === '"') {
        current += '"';
        i += 1;
        continue;
      }
      inQuote = !inQuote;
      continue;
    }
    if (ch === ',' && !inQuote) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Parses a BVE time string (`HH:MM:SS` or `HH:MM`) into seconds since midnight.
 * Returns `null` if empty, `"p"`, or invalid.
 */
export function parseBveTimeToSec(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed || trimmed.toLowerCase() === 'p') return null;
  const parts = trimmed.split(':').map((p) => Number(p));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n))) {
    return null;
  }
  const h = parts[0]!;
  const m = parts[1]!;
  const s = parts[2] ?? 0;
  return h * 3600 + m * 60 + s;
}

/**
 * Formats seconds since midnight as `HH:MM:SS`.
 */
export function formatSecToBveTime(sec: number): string {
  const normalized = ((Math.floor(sec) % 86400) + 86400) % 86400;
  const h = Math.floor(normalized / 3600);
  const m = Math.floor((normalized % 3600) / 60);
  const s = normalized % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Parses a BVE `Structure List` CSV file (`key, relativeFilePath`).
 */
export function parseStructureListText(
  text: string,
  listFilePath: string,
): Map<string, StructureListEntry> {
  const map = new Map<string, StructureListEntry>();
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const cleaned = stripListComment(lines[i]!).trim();
    if (!cleaned) continue;
    const cols = splitCsvRow(cleaned);
    const key = cols[0]?.trim();
    const relPath = cols[1]?.trim();
    if (!key || !relPath) continue;
    const resolved = resolveRelativePath(listFilePath, relPath);
    map.set(key.toLowerCase(), { key, filePath: resolved });
  }

  return map;
}

/**
 * Parses a BVE `Station List 1.00 / 2.00` CSV file:
 * `stationKey, stationText, arrivalTime, departureTime, stoppageTime, defaultTime, signalFlag, alightingTime, passengers, arrivalSoundKey, departureSoundKey, ...`
 */
export function parseStationListText(text: string): Map<string, StationListEntry> {
  const map = new Map<string, StationListEntry>();
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const cleaned = stripListComment(lines[i]!).trim();
    if (!cleaned) continue;
    const cols = splitCsvRow(cleaned);
    const key = cols[0]?.trim();
    if (!key) continue;
    const name = cols[1]?.trim() || key;
    const arrRaw = cols[2]?.trim() ?? '';
    const isPass = arrRaw.toLowerCase() === 'p';
    const arrivalTimeSec = parseBveTimeToSec(arrRaw);
    const departureTimeSec = parseBveTimeToSec(cols[3]);
    const stopNum = Number(cols[4]);
    const stoppageTimeSec = Number.isFinite(stopNum) && stopNum >= 0 ? stopNum : 20;
    const defaultTimeSec = parseBveTimeToSec(cols[5]);
    const sigNum = Number(cols[6]);
    const signalFlag = Number.isFinite(sigNum) ? Math.trunc(sigNum) : 0;
    const alightRaw = cols[7]?.trim() ?? '';
    const alightNum = alightRaw !== '' ? Number(alightRaw) : NaN;
    const alightingTimeSec = Number.isFinite(alightNum) && alightNum >= 0 ? alightNum : 0;
    const passRaw = cols[8]?.trim() ?? '';
    const passNum = passRaw !== '' ? Number(passRaw) : NaN;
    const passengers = Number.isFinite(passNum) && passNum >= 0 ? passNum : 0;
    const arrivalSoundKey = cols[9]?.trim() ? cols[9].trim().toLowerCase() : null;
    const departureSoundKey = cols[10]?.trim() ? cols[10].trim().toLowerCase() : null;
    const reopenRaw = cols[11]?.trim() ?? '';
    const reopenNum = reopenRaw !== '' ? Number(reopenRaw) : NaN;
    const doorReopenProb = Number.isFinite(reopenNum) ? Math.max(0, Math.min(1, reopenNum)) : 0;
    const stuckRaw = cols[12]?.trim() ?? '';
    const stuckNum = stuckRaw !== '' ? Number(stuckRaw) : NaN;
    const stuckInDoorProb = Number.isFinite(stuckNum) ? Math.max(0, Math.min(1, stuckNum)) : 0;

    map.set(key.toLowerCase(), {
      key,
      name,
      arrivalTimeSec,
      isPass,
      departureTimeSec,
      stoppageTimeSec,
      defaultTimeSec,
      signalFlag,
      alightingTimeSec,
      passengers,
      arrivalSoundKey,
      departureSoundKey,
      doorReopenProb,
      stuckInDoorProb,
    });
  }

  return map;
}

export interface ParsedAiTrainFile {
  cars: AiTrainCar[];
  sounds3D: AiTrainSound3D[];
}

/**
 * Parses a BVE `bvets train 0.01 / 1.00` file, extracting both `[structure]` car blocks
 * and `[sound3d]` spatial audio emitter blocks (`A-06`).
 */
export function parseAiTrainFile(text: string): ParsedAiTrainFile {
  const cars: AiTrainCar[] = [];
  const sounds3D: AiTrainSound3D[] = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let section: 'none' | 'structure' | 'sound3d' = 'none';
  let curCar: Partial<AiTrainCar> = {};
  let curSound: Partial<AiTrainSound3D> = {};

  const flush = (): void => {
    if (section === 'structure' && curCar.structureKey) {
      cars.push({
        structureKey: curCar.structureKey.toLowerCase(),
        distance: curCar.distance ?? 0,
        z: curCar.z ?? 0,
        span: curCar.span ?? 20,
      });
    } else if (section === 'sound3d' && curSound.soundKey) {
      sounds3D.push({
        soundKey: curSound.soundKey.toLowerCase(),
        distance: curSound.distance ?? 0,
        x: curSound.x ?? 0,
        y: curSound.y ?? 1.5,
      });
    }
    curCar = {};
    curSound = {};
  };

  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const raw = stripListComment(lines[i]!, true).trim();
    if (!raw) continue;
    if (raw.startsWith('[') && raw.endsWith(']')) {
      flush();
      const sec = raw.slice(1, -1).trim().toLowerCase();
      section = sec === 'structure' ? 'structure' : sec === 'sound3d' ? 'sound3d' : 'none';
      continue;
    }
    if (section === 'none') continue;
    const eq = raw.indexOf('=');
    if (eq === -1) continue;
    const k = raw.slice(0, eq).trim().toLowerCase();
    const v = raw.slice(eq + 1).trim();

    if (section === 'structure') {
      if (k === 'key') curCar.structureKey = v;
      else if (k === 'distance') {
        const n = Number(v);
        if (Number.isFinite(n)) curCar.distance = n;
      } else if (k === 'z') {
        const n = Number(v);
        if (Number.isFinite(n)) curCar.z = n;
      } else if (k === 'span') {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) curCar.span = n;
      }
    } else if (section === 'sound3d') {
      if (k === 'key') curSound.soundKey = v;
      else if (k === 'distance') {
        const n = Number(v);
        if (Number.isFinite(n)) curSound.distance = n;
      } else if (k === 'x') {
        const n = Number(v);
        if (Number.isFinite(n)) curSound.x = n;
      } else if (k === 'y') {
        const n = Number(v);
        if (Number.isFinite(n)) curSound.y = n;
      }
    }
  }
  flush();

  return { cars, sounds3D };
}

/**
 * Parses a BVE `bvets train 0.01 / 1.00` file (`[structure]` blocks with key, distance, z, span).
 */
export function parseAiTrainFileText(text: string): AiTrainCar[] {
  return parseAiTrainFile(text).cars;
}

/**
 * Parses a BVE `Signal Aspects List` CSV file (`key, aspect0Struct, aspect1Struct, ...`).
 */
export function parseSignalListText(text: string): Map<string, SignalAspectListEntry> {
  const map = new Map<string, SignalAspectListEntry>();
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const cleaned = stripListComment(lines[i]!).trim();
    if (!cleaned) continue;
    const cols = splitCsvRow(cleaned);
    const key = cols[0]?.trim();
    if (!key) continue;
    const aspectStructureKeys = new Map<number, string>();
    for (let c = 1; c < cols.length; c++) {
      const sk = cols[c]?.trim().toLowerCase();
      if (sk) aspectStructureKeys.set(c - 1, sk);
    }
    map.set(key.toLowerCase(), { key, aspectStructureKeys });
  }
  return map;
}
