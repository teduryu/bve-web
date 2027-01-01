import { getDataStartLineIndex } from '../map/lists.ts';
import type {
  CurrentCircuitCurves,
  ForceCurveRow,
  PerformanceParamsRow,
  PerformanceParamsTable,
  PerformanceTable,
} from './types.ts';

export interface ParsedPerformanceIndex {
  powerForcePath: string | null;
  brakeForcePath: string | null;
  powerCurrentPath: string | null;
  brakeCurrentPath: string | null;
  powerForceMaxPath: string | null;
  brakeForceMaxPath: string | null;
  powerCurrentMaxPath: string | null;
  brakeCurrentMaxPath: string | null;
  powerCurrent0Path: string | null;
  brakeCurrent0Path: string | null;
  paramsPath: string | null;
  powerParamsPath: string | null;
  brakeParamsPath: string | null;
}

export interface ParsedCurrentTableResult {
  rows: ForceCurveRow[];
  circuits: CurrentCircuitCurves;
}

/**
 * Parses `Performance.txt` / `Notch.txt` INI index file referencing Force, Current,
 * ForceMax, CurrentMax, Current0, and Params CSV tables.
 */
export function parsePerformanceIndexText(text: string): ParsedPerformanceIndex {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let section = '';
  const result: ParsedPerformanceIndex = {
    powerForcePath: null,
    brakeForcePath: null,
    powerCurrentPath: null,
    brakeCurrentPath: null,
    powerForceMaxPath: null,
    brakeForceMaxPath: null,
    powerCurrentMaxPath: null,
    brakeCurrentMaxPath: null,
    powerCurrent0Path: null,
    brakeCurrent0Path: null,
    paramsPath: null,
    powerParamsPath: null,
    brakeParamsPath: null,
  };

  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;

    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim().toLowerCase();
    const val = line.slice(eqIdx + 1).split(';')[0]!.split('#')[0]!.trim();
    if (!val) continue;

    if (section === 'power') {
      if (key === 'force') result.powerForcePath = val;
      else if (key === 'current') result.powerCurrentPath = val;
      else if (key === 'forcemax' || key === 'maxforce') result.powerForceMaxPath = val;
      else if (key === 'currentmax' || key === 'maxcurrent') result.powerCurrentMaxPath = val;
      else if (key === 'current0') result.powerCurrent0Path = val;
      else if (key === 'params') {
        result.powerParamsPath = val;
        if (!result.paramsPath) result.paramsPath = val;
      }
    } else if (section === 'brake') {
      if (key === 'force') result.brakeForcePath = val;
      else if (key === 'current') result.brakeCurrentPath = val;
      else if (key === 'forcemax' || key === 'maxforce') result.brakeForceMaxPath = val;
      else if (key === 'currentmax' || key === 'maxcurrent') result.brakeCurrentMaxPath = val;
      else if (key === 'current0') result.brakeCurrent0Path = val;
      else if (key === 'params') {
        result.brakeParamsPath = val;
        if (!result.paramsPath) result.paramsPath = val;
      }
    } else if (section === '' || section === 'params' || section === 'performance') {
      if (key === 'params') result.paramsPath = val;
      else if (key === 'forcemax' || key === 'maxforce') result.powerForceMaxPath = val;
      else if (key === 'currentmax' || key === 'maxcurrent') result.powerCurrentMaxPath = val;
      else if (key === 'current0') result.powerCurrent0Path = val;
    }
  }

  return result;
}

function finalizeRowsWithInterpolation(
  rawRows: Array<{ speedKmh: number; cells: Array<number | null> }>,
): ForceCurveRow[] {
  if (rawRows.length === 0) return [];
  rawRows.sort((a, b) => a.speedKmh - b.speedKmh);

  const maxCols = rawRows.reduce((m, r) => Math.max(m, r.cells.length), 0);
  if (maxCols === 0) return [];

  // Fill null cells (from blank entries or #a/#b/#c interpolation markers) linearly along speed
  const resolved: ForceCurveRow[] = rawRows.map((r) => ({
    speedKmh: r.speedKmh,
    forcesN: new Array<number>(maxCols).fill(0),
  }));

  for (let col = 0; col < maxCols; col++) {
    const knownIndices: number[] = [];
    for (let i = 0; i < rawRows.length; i++) {
      const v = rawRows[i]!.cells[col];
      if (v !== null && v !== undefined && Number.isFinite(v)) {
        knownIndices.push(i);
        resolved[i]!.forcesN[col] = v;
      }
    }
    if (knownIndices.length === 0) continue;

    for (let i = 0; i < rawRows.length; i++) {
      const v = rawRows[i]!.cells[col];
      if (v !== null && v !== undefined && Number.isFinite(v)) continue;

      // Find nearest known previous and next rows
      let prevIdx = -1;
      let nextIdx = -1;
      for (const ki of knownIndices) {
        if (ki < i) prevIdx = ki;
        else if (ki > i) {
          nextIdx = ki;
          break;
        }
      }

      if (prevIdx !== -1 && nextIdx !== -1) {
        const s0 = rawRows[prevIdx]!.speedKmh;
        const s1 = rawRows[nextIdx]!.speedKmh;
        const v0 = resolved[prevIdx]!.forcesN[col]!;
        const v1 = resolved[nextIdx]!.forcesN[col]!;
        const t = s1 === s0 ? 0 : (rawRows[i]!.speedKmh - s0) / (s1 - s0);
        resolved[i]!.forcesN[col] = v0 + (v1 - v0) * t;
      } else if (prevIdx !== -1) {
        resolved[i]!.forcesN[col] = resolved[prevIdx]!.forcesN[col]!;
      } else if (nextIdx !== -1) {
        resolved[i]!.forcesN[col] = resolved[nextIdx]!.forcesN[col]!;
      }
    }
  }

  return resolved;
}

/**
 * Parses a `BveTs Vehicle Performance Table 1.00 / 2.01` CSV (`speedKmh, v1, v2, ...`).
 * Handles optional headers, `#a/#b/#c` cell markers, and blank-cell linear interpolation.
 */
export function parseForceTableCsv(text: string): ForceCurveRow[] {
  return parseCurrentTableCsv(text).rows;
}

/**
 * Parses a `Current.csv` (or `Force.csv`) supporting `#a`, `#b`, `#c` circuit section tags
 * as well as `#a`/`#b`/`#c` cell markers and multi-column notch tables.
 */
export function parseCurrentTableCsv(text: string): ParsedCurrentTableResult {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const defaultRaw: Array<{ speedKmh: number; cells: Array<number | null> }> = [];
  const circuitRaw: Record<'a' | 'b' | 'c', Array<{ speedKmh: number; cells: Array<number | null> }>> = {
    a: [],
    b: [],
    c: [],
  };
  let activeCircuit: 'a' | 'b' | 'c' | null = null;

  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith(';')) continue;

    // Detect `#a`, `#b`, `#c` circuit section tags (e.g. "#a" or "#b, ...")
    const tagMatch = /^#([abc])\b/i.exec(line);
    if (tagMatch) {
      activeCircuit = tagMatch[1]!.toLowerCase() as 'a' | 'b' | 'c';
      // Check if numeric data follows on the same line after a comma
      const commaIdx = line.indexOf(',');
      if (commaIdx === -1) continue;
      const rest = line.slice(commaIdx + 1).trim();
      if (!rest) continue;
      // Fall through to parse remaining cells only if first token is a number
      const restCells = rest.split(',').map((c) => c.trim());
      if (!restCells[0]) continue;
      const speedKmh = Number(restCells[0]);
      if (!Number.isFinite(speedKmh)) continue;
      const cells: Array<number | null> = [];
      for (let c = 1; c < restCells.length; c++) {
        const rawCell = restCells[c]!;
        if (!rawCell || /^#[abc]$/i.test(rawCell)) {
          cells.push(null);
        } else {
          const val = Number(rawCell);
          cells.push(Number.isFinite(val) ? val : null);
        }
      }
      if (cells.length > 0) {
        circuitRaw[activeCircuit].push({ speedKmh, cells });
      }
      continue;
    }

    if (line.startsWith('#')) continue;

    const rawCells = line.split(',').map((c) => c.trim());
    if (!rawCells[0]) continue;
    const speedKmh = Number(rawCells[0]);
    if (!Number.isFinite(speedKmh)) continue;

    const cells: Array<number | null> = [];
    for (let c = 1; c < rawCells.length; c++) {
      const token = rawCells[c]!;
      if (token === '' || /^#[abc]$/i.test(token)) {
        cells.push(null);
      } else {
        const val = Number(token);
        cells.push(Number.isFinite(val) ? val : null);
      }
    }
    if (cells.length > 0) {
      if (activeCircuit) {
        circuitRaw[activeCircuit].push({ speedKmh, cells });
      } else {
        defaultRaw.push({ speedKmh, cells });
      }
    }
  }

  const circuits: CurrentCircuitCurves = {};
  if (circuitRaw.a.length > 0) circuits.a = finalizeRowsWithInterpolation(circuitRaw.a);
  if (circuitRaw.b.length > 0) circuits.b = finalizeRowsWithInterpolation(circuitRaw.b);
  if (circuitRaw.c.length > 0) circuits.c = finalizeRowsWithInterpolation(circuitRaw.c);

  const rows =
    defaultRaw.length > 0
      ? finalizeRowsWithInterpolation(defaultRaw)
      : (circuits.a ?? circuits.b ?? circuits.c ?? []);

  return { rows, circuits };
}

/**
 * Parses `Params.csv` (extended PerformanceCurve parameters: either speed-indexed CSV with
 * column headers such as `v, ForceMax, CurrentMax, Current0` or scalar `key = value` / `key, value` rows).
 */
export function parsePerformanceParamsCsv(text: string): PerformanceParamsTable {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const rows: PerformanceParamsRow[] = [];
  const scalars: Record<string, number> = {};
  let headers: string[] | null = null;

  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;

    if (line.includes('=')) {
      const eqIdx = line.indexOf('=');
      const k = line.slice(0, eqIdx).trim().toLowerCase();
      const v = Number(line.slice(eqIdx + 1).split(';')[0]!.split('#')[0]!.trim());
      if (k && Number.isFinite(v)) scalars[k] = v;
      continue;
    }

    const cells = line.split(',').map((c) => c.trim());
    if (cells.length < 2 || !cells[0]) continue;

    const firstNum = Number(cells[0]);
    if (!Number.isFinite(firstNum)) {
      // Either a header row (e.g. "Speed, ForceMax, CurrentMax, Current0") or a scalar row ("ForceMax, 50000")
      const secondToken = cells[1] ?? '';
      const secondNum = secondToken !== '' ? Number(secondToken) : Number.NaN;
      if (cells.length === 2 && Number.isFinite(secondNum)) {
        scalars[cells[0]!.toLowerCase()] = secondNum;
      } else if (cells.length !== 2 || secondToken !== '') {
        headers = cells.map((h) => h.toLowerCase());
      }
      continue;
    }

    const values: Record<string, number> = {};
    for (let c = 1; c < cells.length; c++) {
      if (!cells[c]) continue;
      const v = Number(cells[c]);
      if (!Number.isFinite(v)) continue;
      const colName = headers?.[c] || `col${c}`;
      values[colName] = v;
    }
    if (Object.keys(values).length > 0) {
      rows.push({ speedKmh: firstNum, values });
    }
  }

  rows.sort((a, b) => a.speedKmh - b.speedKmh);
  return { rows, scalars };
}

/**
 * Samples a named numeric column from `PerformanceParamsTable` at a given speed (km/h).
 */
export function samplePerformanceParam(
  table: PerformanceParamsTable | null | undefined,
  key: string,
  speedKmh: number,
): number | null {
  if (!table) return null;
  const k = key.toLowerCase();
  if (table.rows.length > 0) {
    const v = Math.max(0, speedKmh);
    const matching = table.rows.filter((r) => r.values[k] !== undefined);
    if (matching.length > 0) {
      if (v <= matching[0]!.speedKmh) return matching[0]!.values[k]!;
      const last = matching[matching.length - 1]!;
      if (v >= last.speedKmh) return last.values[k]!;
      let lo = 0;
      let hi = matching.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (matching[mid]!.speedKmh <= v) lo = mid + 1;
        else hi = mid - 1;
      }
      const r0 = matching[Math.max(0, lo - 1)]!;
      const r1 = matching[Math.min(matching.length - 1, lo)]!;
      if (r1.speedKmh === r0.speedKmh) return r1.values[k]!;
      const t = (v - r0.speedKmh) / (r1.speedKmh - r0.speedKmh);
      return r0.values[k]! + (r1.values[k]! - r0.values[k]!) * t;
    }
  }
  if (table.scalars[k] !== undefined) return table.scalars[k]!;
  return null;
}

/**
 * Linearly interpolates traction or regenerative brake force (N per motorcar) at a given speed & notch.
 * `notch` is 1-based (`1..powerNotchCount`).
 */
export function sampleForceCurve(
  rows: readonly ForceCurveRow[],
  speedKmh: number,
  notch: number,
  extrapolation: 'taper' | 'clamp' = 'taper',
): number {
  if (rows.length === 0 || notch <= 0) return 0;
  const colIdx = Math.min(notch - 1, rows[0]!.forcesN.length - 1);
  if (colIdx < 0) return 0;

  const v = Math.max(0, speedKmh);
  if (v <= rows[0]!.speedKmh) return rows[0]!.forcesN[colIdx] ?? 0;
  const last = rows[rows.length - 1]!;
  if (v >= last.speedKmh) {
    const lastVal = last.forcesN[colIdx] ?? 0;
    if (extrapolation === 'clamp') return lastVal;
    // Taper gently to 0 beyond max table speed
    return Math.max(0, lastVal * Math.max(0, 1 - (v - last.speedKmh) / 30));
  }

  let lo = 0;
  let hi = rows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.speedKmh <= v) lo = mid + 1;
    else hi = mid - 1;
  }
  const r0 = rows[Math.max(0, lo - 1)]!;
  const r1 = rows[Math.min(rows.length - 1, lo)]!;
  if (r1.speedKmh === r0.speedKmh) return r1.forcesN[colIdx] ?? 0;

  const t = (v - r0.speedKmh) / (r1.speedKmh - r0.speedKmh);
  const f0 = r0.forcesN[colIdx] ?? 0;
  const f1 = r1.forcesN[colIdx] ?? 0;
  return f0 + (f1 - f0) * t;
}

export function createDefaultPerformanceTable(): PerformanceTable {
  return {
    powerForce: [
      { speedKmh: 0, forcesN: [15000, 30000, 45000, 55000] },
      { speedKmh: 40, forcesN: [10000, 22000, 35000, 46000] },
      { speedKmh: 80, forcesN: [4000, 10000, 18000, 26000] },
      { speedKmh: 120, forcesN: [0, 2000, 6000, 12000] },
    ],
    brakeForce: [],
    powerCurrent: [],
    brakeCurrent: [],
    powerForceMax: [],
    brakeForceMax: [],
    powerCurrentMax: [],
    brakeCurrentMax: [],
    powerCurrent0: [],
    brakeCurrent0: [],
    powerCurrentCircuits: {},
    brakeCurrentCircuits: {},
    params: null,
  };
}
