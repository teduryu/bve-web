import { resolveRelativePath } from '../../vfs/index.ts';
import type { StationListEntry, StructureListEntry } from './types.ts';

function stripListComment(line: string): string {
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"' || ch === "'") {
      inQuote = !inQuote;
    } else if (!inQuote && ch === '#') {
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

  // Line 0 is the `BveTs Structure List ...` header
  for (let i = 1; i < lines.length; i++) {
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

  for (let i = 1; i < lines.length; i++) {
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
    const arrivalSoundKey = cols[9]?.trim() ? cols[9].trim().toLowerCase() : null;
    const departureSoundKey = cols[10]?.trim() ? cols[10].trim().toLowerCase() : null;

    map.set(key.toLowerCase(), {
      key,
      name,
      arrivalTimeSec,
      isPass,
      departureTimeSec,
      stoppageTimeSec,
      defaultTimeSec,
      signalFlag,
      arrivalSoundKey,
      departureSoundKey,
    });
  }

  return map;
}
