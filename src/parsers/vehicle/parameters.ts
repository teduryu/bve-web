import { getDataStartLineIndex } from '../map/lists.ts';
import type { VehicleParameters } from './types.ts';

export function createDefaultVehicleParameters(): VehicleParameters {
  return {
    firstCar: 'M',
    loadCompensating: true,
    isOneLeverCab: false,
    powerNotchCount: 4,
    brakeNotchCount: 7,
    atsCancelNotch: 1,
    reverserLabels: ['後', '切', '前'],
    powerLabels: ['切', 'P1', 'P2', 'P3', 'P4'],
    brakeLabels: ['切', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'EB'],
    motorcarWeightKg: 32000,
    motorcarCount: 2,
    trailerWeightKg: 26000,
    trailerCount: 2,
    carLengthM: 20,
    maxBcPressurePa: 300000,
    bcPressureRates: [0, 0.14, 0.28, 0.42, 0.56, 0.7, 0.85, 1.0, 1.25],
    compressorUpperPa: 780000,
    compressorLowerPa: 640000,
    brakePriority: true,
    powerLeverDelaySec: 0.25,
    brakeLeverDelaySec: 0.15,
    regenerationLimitKmh: 5.0,
    doorCloseTimeSec: 2.5,
    viewPoint: { x: -0.75, y: 2.4, z: -0.8 },
  };
}

function parseNum(raw: string, fallback: number): number {
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Parses `BveTs Vehicle Parameters 2.01` INI-style text (distinguishing `[Cab]` vs `[OneLeverCab]`).
 */
export function parseVehicleParametersText(text: string): VehicleParameters {
  const params = createDefaultVehicleParameters();
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let section = '';

  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (!raw || raw.startsWith(';') || raw.startsWith('#')) continue;

    if (raw.startsWith('[') && raw.endsWith(']')) {
      section = raw.slice(1, -1).trim().toLowerCase();
      if (section === 'onelevercab') params.isOneLeverCab = true;
      else if (section === 'cab') params.isOneLeverCab = false;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    if (eqIdx === -1) continue;
    const key = raw.slice(0, eqIdx).trim().toLowerCase();
    const val = raw.slice(eqIdx + 1).split(';')[0]!.split('#')[0]!.trim();

    if (section === '') {
      if (key === 'firstcar') params.firstCar = val.toUpperCase() === 'T' ? 'T' : 'M';
      else if (key === 'loadcompensating') params.loadCompensating = val.toLowerCase() === 'true';
    } else if (section === 'cab' || section === 'onelevercab') {
      if (key === 'powernotchcount') params.powerNotchCount = Math.max(1, Math.trunc(parseNum(val, 4)));
      else if (key === 'brakenotchcount') params.brakeNotchCount = Math.max(1, Math.trunc(parseNum(val, 7)));
      else if (key === 'atscancelnotch') params.atsCancelNotch = Math.max(0, Math.trunc(parseNum(val, 1)));
      else if (key === 'reversertext') {
        const parts = val.split(',').map((s) => s.trim());
        if (parts.length >= 3) params.reverserLabels = [parts[0]!, parts[1]!, parts[2]!];
      } else if (key === 'powertext') {
        const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length > 0) params.powerLabels = parts;
      } else if (key === 'braketext') {
        const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length > 0) params.brakeLabels = parts;
      }
    } else if (section === 'dynamics') {
      if (key === 'motorcarweight') params.motorcarWeightKg = Math.max(1000, parseNum(val, 32000));
      else if (key === 'motorcarcount') params.motorcarCount = Math.max(1, Math.trunc(parseNum(val, 1)));
      else if (key === 'trailerweight') params.trailerWeightKg = Math.max(0, parseNum(val, 26000));
      else if (key === 'trailercount') params.trailerCount = Math.max(0, Math.trunc(parseNum(val, 0)));
      else if (key === 'carlength') params.carLengthM = Math.max(5, parseNum(val, 20));
    } else if (section === 'ecb' || section === 'brake') {
      if (key === 'maximumpressure') params.maxBcPressurePa = Math.max(50000, parseNum(val, 300000));
      else if (key === 'pressurerates') {
        const nums = val
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n));
        if (nums.length >= 2) params.bcPressureRates = nums;
      } else if (key === 'leverdelay') {
        params.brakeLeverDelaySec = Math.max(0, parseNum(val, params.brakeLeverDelaySec));
      }
    } else if (section === 'compressor') {
      if (key === 'upperpressure') params.compressorUpperPa = Math.max(200000, parseNum(val, 780000));
      else if (key === 'lowerpressure') params.compressorLowerPa = Math.max(100000, parseNum(val, 640000));
    } else if (section === 'maincircuit') {
      if (key === 'brakepriority') params.brakePriority = val.toLowerCase() !== 'false';
      else if (key === 'leverdelay') params.powerLeverDelaySec = Math.max(0, parseNum(val, params.powerLeverDelaySec));
      else if (key === 'regenerationlimit') params.regenerationLimitKmh = Math.max(0, parseNum(val, params.regenerationLimitKmh));
    } else if (section === 'door') {
      if (key === 'closetime') params.doorCloseTimeSec = Math.max(0, parseNum(val, params.doorCloseTimeSec));
    } else if (section === 'viewpoint') {
      if (key === 'x') params.viewPoint.x = parseNum(val, params.viewPoint.x);
      else if (key === 'y') params.viewPoint.y = parseNum(val, params.viewPoint.y);
      else if (key === 'z') params.viewPoint.z = parseNum(val, params.viewPoint.z);
    }
  }

  // Ensure pressure rates cover [0 .. brakeNotchCount + 1 (EB)]
  if (params.bcPressureRates.length < params.brakeNotchCount + 2) {
    const rates: number[] = [0];
    for (let i = 1; i <= params.brakeNotchCount; i++) {
      rates.push(i / params.brakeNotchCount);
    }
    rates.push(1.25);
    params.bcPressureRates = rates;
  }

  return params;
}
