import type { ForceCurveRow, PerformanceTable } from './types.ts';

export interface ParsedPerformanceIndex {
  powerForcePath: string | null;
  brakeForcePath: string | null;
  powerCurrentPath: string | null;
  brakeCurrentPath: string | null;
}

/**
 * Parses `Performance.txt` / `Notch.txt` INI index file referencing Force CSV tables.
 */
export function parsePerformanceIndexText(text: string): ParsedPerformanceIndex {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let section = '';
  let powerForcePath: string | null = null;
  let brakeForcePath: string | null = null;
  let powerCurrentPath: string | null = null;
  let brakeCurrentPath: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;

    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim().toLowerCase();
    const val = line.slice(eqIdx + 1).split(';')[0]!.split('#')[0]!.trim();

    if (section === 'power' && key === 'force' && val) {
      powerForcePath = val;
    } else if (section === 'brake' && key === 'force' && val) {
      brakeForcePath = val;
    } else if (section === 'power' && key === 'current' && val) {
      powerCurrentPath = val;
    } else if (section === 'brake' && key === 'current' && val) {
      brakeCurrentPath = val;
    }
  }

  return { powerForcePath, brakeForcePath, powerCurrentPath, brakeCurrentPath };
}

/**
 * Parses a `BveTs Vehicle Performance Table 1.00 / 2.01` CSV (`speedKmh, force1, force2, ...`).
 */
export function parseForceTableCsv(text: string): ForceCurveRow[] {
  const rows: ForceCurveRow[] = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const cells = line.split(',').map((c) => c.trim());
    const speedKmh = Number(cells[0]);
    if (!Number.isFinite(speedKmh)) continue;

    const forcesN: number[] = [];
    for (let c = 1; c < cells.length; c++) {
      const val = cells[c] === '' ? 0 : Number(cells[c]);
      forcesN.push(Number.isFinite(val) ? val : 0);
    }
    if (forcesN.length > 0) {
      rows.push({ speedKmh, forcesN });
    }
  }

  rows.sort((a, b) => a.speedKmh - b.speedKmh);
  return rows;
}

/**
 * Linearly interpolates traction or regenerative brake force (N per motorcar) at a given speed & notch.
 * `notch` is 1-based (`1..powerNotchCount`).
 */
export function sampleForceCurve(rows: readonly ForceCurveRow[], speedKmh: number, notch: number): number {
  if (rows.length === 0 || notch <= 0) return 0;
  const colIdx = Math.min(notch - 1, rows[0]!.forcesN.length - 1);
  if (colIdx < 0) return 0;

  const v = Math.max(0, speedKmh);
  if (v <= rows[0]!.speedKmh) return rows[0]!.forcesN[colIdx] ?? 0;
  const last = rows[rows.length - 1]!;
  if (v >= last.speedKmh) {
    // Taper gently to 0 beyond max table speed
    return Math.max(0, (last.forcesN[colIdx] ?? 0) * Math.max(0, 1 - (v - last.speedKmh) / 30));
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
  };
}
