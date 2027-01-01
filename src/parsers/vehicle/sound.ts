import { resolveRelativePath } from '../../vfs/index.ts';
import type {
  MotorNoiseChannelPoint,
  MotorNoiseTable,
  VehicleSoundConfig,
} from './types.ts';

export interface ParsedMotorNoiseIndex {
  powerVolumePath: string | null;
  powerFrequencyPath: string | null;
  brakeVolumePath: string | null;
  brakeFrequencyPath: string | null;
}

function resolveSoundFile(basePath: string, rel: string): string | null {
  const cleaned = rel.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned) return null;
  return resolveRelativePath(basePath, cleaned);
}

/**
 * Parses BVE 4/5/6 `Sound.txt` (`Version 1.0`, `BveTs Vehicle Sound 2.00 / 3.01`).
 */
export function parseVehicleSoundText(text: string, soundPath: string): VehicleSoundConfig {
  const config: VehicleSoundConfig = {
    motor: new Map(),
    run: new Map(),
    flange: new Map(),
    switch: new Map(),
    ats: new Map(),
    horn: {},
    brake: {},
    brakeHandle: {},
    masterController: {},
    reverser: {},
    compressor: {},
    door: {},
    others: {},
    airSpring: {},
    breaker: {},
  };

  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let section = '';

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1).trim().toLowerCase();
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const rawKey = trimmed.slice(0, eqIdx).trim();
    const key = rawKey.toLowerCase();
    const valRaw = trimmed.slice(eqIdx + 1).split(';')[0]!.trim();
    const resolved = resolveSoundFile(soundPath, valRaw);
    if (!resolved) continue;

    if (section === 'motor') {
      const idx = Number.parseInt(key, 10);
      if (Number.isFinite(idx)) config.motor.set(idx, resolved);
    } else if (section === 'run') {
      const idx = Number.parseInt(key, 10);
      if (Number.isFinite(idx)) config.run.set(idx, resolved);
    } else if (section === 'flange') {
      const idx = Number.parseInt(key, 10);
      if (Number.isFinite(idx)) config.flange.set(idx, resolved);
    } else if (section === 'switch') {
      const idx = Number.parseInt(key, 10);
      if (Number.isFinite(idx)) config.switch.set(idx, resolved);
    } else if (section === 'ats') {
      const idx = Number.parseInt(key, 10);
      if (Number.isFinite(idx)) config.ats.set(idx, resolved);
    } else if (section === 'horn') {
      if (key === 'primary') config.horn.primary = resolved;
      else if (key === 'primary loop') config.horn.primaryLoop = resolved;
      else if (key === 'primary release') config.horn.primaryRelease = resolved;
      else if (key === 'secondary') config.horn.secondary = resolved;
      else if (key === 'secondary loop') config.horn.secondaryLoop = resolved;
      else if (key === 'secondary release') config.horn.secondaryRelease = resolved;
      else if (key === 'music') config.horn.music = resolved;
    } else if (section === 'brake') {
      if (key === 'bc release high') config.brake.bcReleaseHigh = resolved;
      else if (key === 'bc release') config.brake.bcRelease = resolved;
      else if (key === 'bc release full') config.brake.bcReleaseFull = resolved;
      else if (key === 'emergency' || key === 'eb') config.brake.emergency = resolved;
    } else if (section === 'brake handle') {
      if (key === 'min') config.brakeHandle.min = resolved;
      else if (key === 'release') config.brakeHandle.release = resolved;
      else if (key === 'apply') config.brakeHandle.apply = resolved;
      else if (key === 'max') config.brakeHandle.max = resolved;
    } else if (section === 'master controller') {
      if (key === 'min') config.masterController.min = resolved;
      else if (key === 'down') config.masterController.down = resolved;
      else if (key === 'up') config.masterController.up = resolved;
      else if (key === 'max') config.masterController.max = resolved;
    } else if (section === 'reverser') {
      if (key === 'on') config.reverser.on = resolved;
      else if (key === 'off') config.reverser.off = resolved;
    } else if (section === 'compressor') {
      if (key === 'attack') config.compressor.attack = resolved;
      else if (key === 'loop') config.compressor.loop = resolved;
      else if (key === 'release') config.compressor.release = resolved;
    } else if (section === 'door') {
      if (key === 'open left') config.door.openLeft = resolved;
      else if (key === 'open right') config.door.openRight = resolved;
      else if (key === 'close left') config.door.closeLeft = resolved;
      else if (key === 'close right') config.door.closeRight = resolved;
    } else if (section === 'others') {
      if (key === 'noise') config.others.noise = resolved;
      else if (key === 'shoe') config.others.shoe = resolved;
    } else if (section === 'airspring' || section === 'air spring' || section === 'spring') {
      if (key === 'air high' || key === 'high') config.airSpring.airHigh = resolved;
      else if (key === 'air low' || key === 'low') config.airSpring.airLow = resolved;
    } else if (section === 'breaker') {
      if (key === 'on') config.breaker.on = resolved;
      else if (key === 'off') config.breaker.off = resolved;
    }
  }

  return config;
}

/**
 * Parses `MotorNoise.txt` (`[Power]` and `[Brake]` Volume/Frequency CSV references).
 */
export function parseMotorNoiseIndexText(text: string): ParsedMotorNoiseIndex {
  const result: ParsedMotorNoiseIndex = {
    powerVolumePath: null,
    powerFrequencyPath: null,
    brakeVolumePath: null,
    brakeFrequencyPath: null,
  };

  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let section = '';

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1).trim().toLowerCase();
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const val = trimmed.slice(eqIdx + 1).split(';')[0]!.trim().replace(/^['"]|['"]$/g, '');
    if (!val) continue;

    if (section === 'power') {
      if (key === 'volume') result.powerVolumePath = val;
      else if (key === 'frequency') result.powerFrequencyPath = val;
    } else if (section === 'brake') {
      if (key === 'volume') result.brakeVolumePath = val;
      else if (key === 'frequency') result.brakeFrequencyPath = val;
    }
  }

  return result;
}

/**
 * Parses a sparse `Bvets Motor Noise Table 0.01` CSV (`PowerVol.csv`, `PowerFreq.csv`, etc.).
 * Empty cells are skipped per-channel so linear interpolation bridges defined speed breakpoints.
 */
export function parseMotorNoiseTableCsv(text: string): MotorNoiseTable {
  const channels = new Map<number, MotorNoiseChannelPoint[]>();
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);

  let channelIds: number[] | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(';')) continue;
    if (/^bvets\s+motor\s+noise/i.test(trimmed)) continue;

    const cols = trimmed.split(',').map((c) => c.trim());
    if (cols.length < 2) continue;

    // Channel header row: #,0,1,2,3,...
    if (cols[0] === '#' || cols[0]?.startsWith('#')) {
      channelIds = [];
      for (let c = 1; c < cols.length; c++) {
        const id = Number.parseInt(cols[c] ?? '', 10);
        channelIds.push(Number.isFinite(id) ? id : c - 1);
      }
      continue;
    }

    const speedKmh = Number(cols[0]);
    if (!Number.isFinite(speedKmh)) continue;

    for (let c = 1; c < cols.length; c++) {
      const cell = cols[c];
      if (!cell) continue;
      const val = Number(cell);
      if (!Number.isFinite(val)) continue;
      const chId = channelIds ? (channelIds[c - 1] ?? c - 1) : c - 1;
      let arr = channels.get(chId);
      if (!arr) {
        arr = [];
        channels.set(chId, arr);
      }
      arr.push({ speedKmh, value: val });
    }
  }

  for (const pts of channels.values()) {
    pts.sort((a, b) => a.speedKmh - b.speedKmh);
  }

  return { channels };
}

/**
 * Samples a motor noise channel curve at `speedKmh` via linear interpolation.
 * For `mode === 'volume'`, returns 0 outside defined bounds if endpoints are 0, otherwise clamps.
 * For `mode === 'frequency'`, clamps to endpoint pitch multipliers (default 1.0 if empty).
 */
export function sampleMotorNoiseChannel(
  points: readonly MotorNoiseChannelPoint[] | undefined,
  speedKmh: number,
  mode: 'volume' | 'frequency',
): number {
  if (!points || points.length === 0) return mode === 'frequency' ? 1 : 0;
  const v = Math.max(0, speedKmh);
  if (v <= points[0]!.speedKmh) {
    return mode === 'volume' && v < points[0]!.speedKmh ? 0 : points[0]!.value;
  }
  const last = points[points.length - 1]!;
  if (v >= last.speedKmh) {
    // BVE 5/6 MotorNoise Frequency tables extrapolate linearly past the last defined speed
    // (e.g. (0, 0) -> (12.1, 1.0) continues rising at v / 12.1 above 12.1 km/h).
    if (mode === 'frequency' && points.length >= 2) {
      const prev = points[points.length - 2]!;
      const ds = last.speedKmh - prev.speedKmh;
      if (ds > 1e-6) {
        const slope = (last.value - prev.value) / ds;
        return Math.max(0, last.value + slope * (v - last.speedKmh));
      }
    }
    return last.value;
  }

  let lo = 0;
  let hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.speedKmh <= v) lo = mid;
    else hi = mid;
  }

  const p0 = points[lo]!;
  const p1 = points[hi]!;
  if (p1.speedKmh === p0.speedKmh) return p1.value;
  const t = (v - p0.speedKmh) / (p1.speedKmh - p0.speedKmh);
  return p0.value + (p1.value - p0.value) * t;
}
