import { getDataStartLineIndex } from '../map/lists.ts';
import type { VehicleParameters } from './types.ts';

export function createDefaultVehicleParameters(): VehicleParameters {
  return {
    firstCar: 'M',
    loadCompensating: true,
    isOneLeverCab: false,
    brakeControlType: 'ecb',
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
    bcServo: {
      rateUpPaPerSec: 450000,
      rateDownPaPerSec: 380000,
      delaySec: 0,
    },
    airSupplement: {
      rateUpPaPerSec: 400000,
      rateDownPaPerSec: 350000,
      delaySec: 0.08,
    },
    pneumatic: {
      erNormalPa: 490000,
      bpNormalPa: 490000,
      erRateUpPaPerSec: 120000,
      erRateDownPaPerSec: 140000,
      bpRateUpPaPerSec: 140000,
      bpRateDownPaPerSec: 180000,
      sapRateUpPaPerSec: 350000,
      sapRateDownPaPerSec: 300000,
      brakeCylinderRatio: 2.5,
      compressorRatePaPerSec: 18000,
    },
    dynamics: {
      motorcarInertia: 1.09,
      trailerInertia: 1.05,
      resistanceA: 13.0,
      resistanceB: 0.22,
      resistanceC: null,
      curveResistanceFactor: 0.6,
    },
    control: {
      powerDelayUpSec: 0.25,
      powerDelayDownSec: 0.08,
      brakeDelayUpSec: 0.15,
      brakeDelayDownSec: 0.12,
      jerkLimitMs3: null,
      hasConstantSpeedControl: false,
      constantSpeedMinKmh: 15,
      hasHoldingBrake: false,
      holdingBrakeDecelMs2: 0.35,
      reAdhesionFactor: 0.55,
    },
  };
}

function parseNum(raw: string, fallback: number): number {
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Normalizes rotary inertia parameter: accepts either additive fraction (e.g. `0.09` -> `1.09`)
 * or direct multiplier (e.g. `1.09` -> `1.09`).
 */
function normalizeInertiaFactor(val: number, fallback: number): number {
  if (!Number.isFinite(val) || val < 0) return fallback;
  if (val < 0.5) return 1 + val;
  return Math.max(1.0, val);
}

/**
 * Parses `BveTs Vehicle Parameters 2.01` INI-style text (including `[OneLeverCab]`, `[Cab]`,
 * `[ECB]`/`[SMEE]`/`[CL]`, `[BcServo]`, `[AirSupplement]`, `[Dynamics]`, `[Resistance]`, etc.).
 */
export function parseVehicleParametersText(text: string): VehicleParameters {
  const params = createDefaultVehicleParameters();
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let section = '';
  let hasExplicitPressureRates = false;
  let hasExplicitPowerLabels = false;
  let hasExplicitBrakeLabels = false;

  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (!raw || raw.startsWith(';') || raw.startsWith('#')) continue;

    if (raw.startsWith('[') && raw.endsWith(']')) {
      section = raw.slice(1, -1).trim().toLowerCase();
      if (section === 'onelevercab') params.isOneLeverCab = true;
      else if (section === 'cab') params.isOneLeverCab = false;
      else if (section === 'ecb') params.brakeControlType = 'ecb';
      else if (section === 'smee') params.brakeControlType = 'smee';
      else if (section === 'cl' || section === 'autoair' || section === 'automaticair') {
        params.brakeControlType = 'cl';
      }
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
      } else if (key === 'powertext' || key === 'powernotchtext') {
        const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length > 0) {
          params.powerLabels = parts;
          hasExplicitPowerLabels = true;
        }
      } else if (key === 'braketext' || key === 'brakenotchtext') {
        const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length > 0) {
          params.brakeLabels = parts;
          hasExplicitBrakeLabels = true;
        }
      } else if (key === 'constantspeedcontrol' || key === 'constantspeed') {
        params.control.hasConstantSpeedControl = val.toLowerCase() === 'true' || parseNum(val, 0) > 0;
      } else if (key === 'holdingbrake' || key === 'holdingbrakenotch' || key === 'holdingbrakecount') {
        params.control.hasHoldingBrake = val.toLowerCase() === 'true' || parseNum(val, 0) > 0;
      }
    } else if (section === 'dynamics') {
      if (key === 'motorcarweight') params.motorcarWeightKg = Math.max(1000, parseNum(val, 32000));
      else if (key === 'motorcarcount') params.motorcarCount = Math.max(1, Math.trunc(parseNum(val, 1)));
      else if (key === 'trailerweight') params.trailerWeightKg = Math.max(0, parseNum(val, 26000));
      else if (key === 'trailercount') params.trailerCount = Math.max(0, Math.trunc(parseNum(val, 0)));
      else if (key === 'carlength') params.carLengthM = Math.max(5, parseNum(val, 20));
      else if (key === 'motorcarinertia') {
        params.dynamics.motorcarInertia = normalizeInertiaFactor(parseNum(val, 1.09), 1.09);
      } else if (key === 'trailerinertia') {
        params.dynamics.trailerInertia = normalizeInertiaFactor(parseNum(val, 1.05), 1.05);
      } else if (key === 'rotaryinertia' || key === 'inertia') {
        const f = normalizeInertiaFactor(parseNum(val, 1.07), 1.07);
        params.dynamics.motorcarInertia = f;
        params.dynamics.trailerInertia = f;
      } else if (key === 'runningresistance' || key === 'davis') {
        const nums = val.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
        if (nums.length >= 1) params.dynamics.resistanceA = Math.max(0, nums[0]!);
        if (nums.length >= 2) params.dynamics.resistanceB = Math.max(0, nums[1]!);
        if (nums.length >= 3) params.dynamics.resistanceC = Math.max(0, nums[2]!);
      } else if (key === 'runningresistancea' || key === 'resistancea') {
        params.dynamics.resistanceA = Math.max(0, parseNum(val, params.dynamics.resistanceA));
      } else if (key === 'runningresistanceb' || key === 'resistanceb') {
        params.dynamics.resistanceB = Math.max(0, parseNum(val, params.dynamics.resistanceB));
      } else if (key === 'runningresistancec' || key === 'resistancec') {
        params.dynamics.resistanceC = Math.max(0, parseNum(val, 0));
      } else if (key === 'curveresistance' || key === 'curveresistancefactor') {
        params.dynamics.curveResistanceFactor = Math.max(0, parseNum(val, params.dynamics.curveResistanceFactor));
      } else if (key === 'jerklimit' || key === 'maxjerk') {
        const j = parseNum(val, 0);
        params.control.jerkLimitMs3 = j > 0 ? j : null;
      }
    } else if (section === 'resistance') {
      if (key === 'a' || key === 'runningresistancea') {
        params.dynamics.resistanceA = Math.max(0, parseNum(val, params.dynamics.resistanceA));
      } else if (key === 'b' || key === 'runningresistanceb') {
        params.dynamics.resistanceB = Math.max(0, parseNum(val, params.dynamics.resistanceB));
      } else if (key === 'c' || key === 'runningresistancec') {
        params.dynamics.resistanceC = Math.max(0, parseNum(val, 0));
      } else if (key === 'curve' || key === 'curveresistance') {
        params.dynamics.curveResistanceFactor = Math.max(0, parseNum(val, params.dynamics.curveResistanceFactor));
      }
    } else if (section === 'ecb' || section === 'brake' || section === 'smee' || section === 'cl' || section === 'autoair' || section === 'airbrake') {
      if (key === 'maximumpressure') params.maxBcPressurePa = Math.max(50000, parseNum(val, 300000));
      else if (key === 'pressurerates') {
        const nums = val
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n));
        if (nums.length >= 2) {
          params.bcPressureRates = nums;
          hasExplicitPressureRates = true;
        }
      } else if (key === 'leverdelay') {
        const d = Math.max(0, parseNum(val, params.brakeLeverDelaySec));
        params.brakeLeverDelaySec = d;
        params.control.brakeDelayUpSec = d;
        params.control.brakeDelayDownSec = d;
      } else if (key === 'delayup' || key === 'brakedelayup') {
        params.control.brakeDelayUpSec = Math.max(0, parseNum(val, params.control.brakeDelayUpSec));
        params.brakeLeverDelaySec = params.control.brakeDelayUpSec;
      } else if (key === 'delaydown' || key === 'brakedelaydown') {
        params.control.brakeDelayDownSec = Math.max(0, parseNum(val, params.control.brakeDelayDownSec));
      } else if (key === 'jerklimit' || key === 'maxjerk') {
        const j = parseNum(val, 0);
        params.control.jerkLimitMs3 = j > 0 ? j : null;
      } else if (key === 'holdingbrakedecel') {
        params.control.holdingBrakeDecelMs2 = Math.max(0.05, parseNum(val, params.control.holdingBrakeDecelMs2));
      } else if (key === 'controltype' || key === 'type') {
        const low = val.toLowerCase();
        if (low === 'smee') params.brakeControlType = 'smee';
        else if (low === 'cl' || low === 'autoair' || low === 'automatic') params.brakeControlType = 'cl';
        else if (low === 'ecb') params.brakeControlType = 'ecb';
      } else if (key === 'ernormalpressure' || key === 'normalpressure') {
        params.pneumatic.erNormalPa = Math.max(100000, parseNum(val, params.pneumatic.erNormalPa));
      } else if (key === 'bpnormalpressure') {
        params.pneumatic.bpNormalPa = Math.max(100000, parseNum(val, params.pneumatic.bpNormalPa));
      } else if (key === 'errateup') {
        params.pneumatic.erRateUpPaPerSec = Math.max(1000, parseNum(val, params.pneumatic.erRateUpPaPerSec));
      } else if (key === 'erratedown') {
        params.pneumatic.erRateDownPaPerSec = Math.max(1000, parseNum(val, params.pneumatic.erRateDownPaPerSec));
      } else if (key === 'bprateup') {
        params.pneumatic.bpRateUpPaPerSec = Math.max(1000, parseNum(val, params.pneumatic.bpRateUpPaPerSec));
      } else if (key === 'bpratedown') {
        params.pneumatic.bpRateDownPaPerSec = Math.max(1000, parseNum(val, params.pneumatic.bpRateDownPaPerSec));
      } else if (key === 'saprateup') {
        params.pneumatic.sapRateUpPaPerSec = Math.max(1000, parseNum(val, params.pneumatic.sapRateUpPaPerSec));
      } else if (key === 'sapratedown') {
        params.pneumatic.sapRateDownPaPerSec = Math.max(1000, parseNum(val, params.pneumatic.sapRateDownPaPerSec));
      } else if (key === 'brakecylinderratio' || key === 'bcratio') {
        params.pneumatic.brakeCylinderRatio = Math.max(0.5, parseNum(val, params.pneumatic.brakeCylinderRatio));
      }
    } else if (section === 'bcservo') {
      if (key === 'rateup' || key === 'pressurerateup' || key === 'increaserate' || key === 'riserate') {
        params.bcServo.rateUpPaPerSec = Math.max(1000, parseNum(val, params.bcServo.rateUpPaPerSec));
      } else if (key === 'ratedown' || key === 'pressureratedown' || key === 'decreaserate' || key === 'fallrate') {
        params.bcServo.rateDownPaPerSec = Math.max(1000, parseNum(val, params.bcServo.rateDownPaPerSec));
      } else if (key === 'delay' || key === 'leverdelay') {
        params.bcServo.delaySec = Math.max(0, parseNum(val, params.bcServo.delaySec));
      } else if (key === 'maximumpressure') {
        params.maxBcPressurePa = Math.max(50000, parseNum(val, params.maxBcPressurePa));
      }
    } else if (section === 'airsupplement') {
      if (key === 'rateup' || key === 'pressurerateup' || key === 'increaserate' || key === 'riserate') {
        params.airSupplement.rateUpPaPerSec = Math.max(1000, parseNum(val, params.airSupplement.rateUpPaPerSec));
      } else if (key === 'ratedown' || key === 'pressureratedown' || key === 'decreaserate' || key === 'fallrate') {
        params.airSupplement.rateDownPaPerSec = Math.max(1000, parseNum(val, params.airSupplement.rateDownPaPerSec));
      } else if (key === 'delay') {
        params.airSupplement.delaySec = Math.max(0, parseNum(val, params.airSupplement.delaySec));
      }
    } else if (section === 'compressor') {
      if (key === 'upperpressure') params.compressorUpperPa = Math.max(200000, parseNum(val, 780000));
      else if (key === 'lowerpressure') params.compressorLowerPa = Math.max(100000, parseNum(val, 640000));
      else if (key === 'rate' || key === 'chargerate') {
        params.pneumatic.compressorRatePaPerSec = Math.max(1000, parseNum(val, params.pneumatic.compressorRatePaPerSec));
      }
    } else if (section === 'maincircuit') {
      if (key === 'brakepriority') {
        const low = val.toLowerCase();
        params.brakePriority = low === 'true' || (low !== 'false' && parseNum(val, 1) > 0);
      }
      else if (key === 'leverdelay') {
        const d = Math.max(0, parseNum(val, params.powerLeverDelaySec));
        params.powerLeverDelaySec = d;
        params.control.powerDelayUpSec = d;
        params.control.powerDelayDownSec = d;
      } else if (key === 'delayup' || key === 'powerdelayup') {
        params.control.powerDelayUpSec = Math.max(0, parseNum(val, params.control.powerDelayUpSec));
        params.powerLeverDelaySec = params.control.powerDelayUpSec;
      } else if (key === 'delaydown' || key === 'powerdelaydown') {
        params.control.powerDelayDownSec = Math.max(0, parseNum(val, params.control.powerDelayDownSec));
      } else if (key === 'regenerationlimit') {
        params.regenerationLimitKmh = Math.max(0, parseNum(val, params.regenerationLimitKmh));
      } else if (key === 'constantspeedcontrol' || key === 'constantspeed') {
        params.control.hasConstantSpeedControl = val.toLowerCase() === 'true' || parseNum(val, 0) > 0;
      } else if (key === 'constantspeedmin') {
        params.control.constantSpeedMinKmh = Math.max(0, parseNum(val, params.control.constantSpeedMinKmh));
      } else if (key === 'holdingbrake') {
        params.control.hasHoldingBrake = val.toLowerCase() === 'true' || parseNum(val, 0) > 0;
      } else if (key === 'jerklimit' || key === 'maxjerk') {
        const j = parseNum(val, 0);
        params.control.jerkLimitMs3 = j > 0 ? j : null;
      } else if (key === 'readhesionfactor' || key === 'readhesionrate') {
        params.control.reAdhesionFactor = Math.max(0.2, Math.min(0.95, parseNum(val, params.control.reAdhesionFactor)));
      }
    } else if (section === 'door') {
      if (key === 'closetime') params.doorCloseTimeSec = Math.max(0, parseNum(val, params.doorCloseTimeSec));
    } else if (section === 'viewpoint') {
      if (key === 'x') params.viewPoint.x = parseNum(val, params.viewPoint.x);
      else if (key === 'y') params.viewPoint.y = parseNum(val, params.viewPoint.y);
      else if (key === 'z') params.viewPoint.z = parseNum(val, params.viewPoint.z);
    }
  }

  // Regenerate default notch labels when notch count differs from default without explicit labels
  if (!hasExplicitPowerLabels && params.powerLabels.length !== params.powerNotchCount + 1) {
    const labels: string[] = ['切'];
    for (let i = 1; i <= params.powerNotchCount; i++) labels.push(`P${i}`);
    params.powerLabels = labels;
  }
  if (!hasExplicitBrakeLabels && params.brakeLabels.length !== params.brakeNotchCount + 2) {
    const labels: string[] = ['切'];
    for (let i = 1; i <= params.brakeNotchCount; i++) labels.push(`B${i}`);
    labels.push('EB');
    params.brakeLabels = labels;
  }

  // Ensure pressure rates cover [0 .. brakeNotchCount + 1 (EB)]
  if (
    (!hasExplicitPressureRates && params.bcPressureRates.length !== params.brakeNotchCount + 2) ||
    params.bcPressureRates.length < params.brakeNotchCount + 2
  ) {
    const rates: number[] = [0];
    for (let i = 1; i <= params.brakeNotchCount; i++) {
      rates.push(i / params.brakeNotchCount);
    }
    rates.push(1.25);
    params.bcPressureRates = rates;
  }

  if (params.compressorLowerPa >= params.compressorUpperPa) {
    const lo = Math.min(params.compressorLowerPa, params.compressorUpperPa);
    const hi = Math.max(params.compressorLowerPa, params.compressorUpperPa);
    params.compressorLowerPa = lo;
    params.compressorUpperPa = Math.max(hi, lo + 20000);
  }
  return params;
}
