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
 * Parses a BVE `Station List` CSV file (`key, name, ...`).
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
    map.set(key.toLowerCase(), { key, name });
  }

  return map;
}
