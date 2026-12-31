import { parseVehicleConfigText } from '../../audit/scenarioParser.ts';
import { resolveRelativePath, type VirtualFileSystem } from '../../vfs/index.ts';
import { parsePanelText } from './panel.ts';
import { createDefaultVehicleParameters, parseVehicleParametersText } from './parameters.ts';
import {
  createDefaultPerformanceTable,
  parseForceTableCsv,
  parsePerformanceIndexText,
} from './performance.ts';
import {
  parseMotorNoiseIndexText,
  parseMotorNoiseTableCsv,
  parseVehicleSoundText,
} from './sound.ts';
import type {
  LoadedVehicleSpec,
  MotorNoiseConfig,
  MotorNoiseTable,
  PanelConfig,
  VehicleSoundConfig,
} from './types.ts';

async function loadOptionalMotorCsv(
  vfs: VirtualFileSystem,
  basePath: string,
  relPath: string | null,
  warnings: string[],
): Promise<MotorNoiseTable | null> {
  if (!relPath) return null;
  const resolved = resolveRelativePath(basePath, relPath);
  if (!vfs.has(resolved)) {
    warnings.push(`MotorNoise table not found: ${resolved}`);
    return null;
  }
  const txt = await vfs.readText(resolved);
  return parseMotorNoiseTableCsv(txt.text);
}

/**
 * Loads a complete BVE 5/6 vehicle definition (`Vehicle 0.03 / 2.00`, `Parameters`,
 * `PerformanceCurve`, `Panel`, `Sound`, and `MotorNoise`) from a `VirtualFileSystem`.
 */
export async function loadVehicleFromVfs(
  vfs: VirtualFileSystem,
  vehiclePath: string,
): Promise<LoadedVehicleSpec> {
  const warnings: string[] = [];
  let parameters = createDefaultVehicleParameters();
  let performance = createDefaultPerformanceTable();
  let panel: PanelConfig | null = null;
  let sound: VehicleSoundConfig | null = null;
  let motorNoise: MotorNoiseConfig | null = null;

  if (!vfs.has(vehiclePath)) {
    warnings.push(`Vehicle file not found: ${vehiclePath}`);
    return { vehiclePath, parameters, performance, panel, sound, motorNoise, warnings };
  }

  const vehText = await vfs.readText(vehiclePath);
  const vehConfig = parseVehicleConfigText(vehText.text);

  if (vehConfig.parameters) {
    const paramPath = resolveRelativePath(vehiclePath, vehConfig.parameters);
    if (vfs.has(paramPath)) {
      const pText = await vfs.readText(paramPath);
      parameters = parseVehicleParametersText(pText.text);
    } else {
      warnings.push(`Parameters file not found: ${paramPath}`);
    }
  }

  if (vehConfig.performanceCurve) {
    const perfPath = resolveRelativePath(vehiclePath, vehConfig.performanceCurve);
    if (vfs.has(perfPath)) {
      const idxText = await vfs.readText(perfPath);
      const idx = parsePerformanceIndexText(idxText.text);
      if (idx.powerForcePath) {
        const pfPath = resolveRelativePath(perfPath, idx.powerForcePath);
        if (vfs.has(pfPath)) {
          const csv = await vfs.readText(pfPath);
          const rows = parseForceTableCsv(csv.text);
          if (rows.length > 0) performance.powerForce = rows;
        } else {
          warnings.push(`Power force table not found: ${pfPath}`);
        }
      }
      if (idx.brakeForcePath) {
        const bfPath = resolveRelativePath(perfPath, idx.brakeForcePath);
        if (vfs.has(bfPath)) {
          const csv = await vfs.readText(bfPath);
          performance.brakeForce = parseForceTableCsv(csv.text);
        }
      }
      if (idx.powerCurrentPath) {
        const pcPath = resolveRelativePath(perfPath, idx.powerCurrentPath);
        if (vfs.has(pcPath)) {
          const csv = await vfs.readText(pcPath);
          performance.powerCurrent = parseForceTableCsv(csv.text);
        }
      }
      if (idx.brakeCurrentPath) {
        const bcPath = resolveRelativePath(perfPath, idx.brakeCurrentPath);
        if (vfs.has(bcPath)) {
          const csv = await vfs.readText(bcPath);
          performance.brakeCurrent = parseForceTableCsv(csv.text);
        }
      }
    } else {
      warnings.push(`PerformanceCurve file not found: ${perfPath}`);
    }
  }

  if (vehConfig.panel) {
    const panelPath = resolveRelativePath(vehiclePath, vehConfig.panel);
    if (vfs.has(panelPath)) {
      const panText = await vfs.readText(panelPath);
      panel = parsePanelText(panText.text, panelPath);
    } else {
      warnings.push(`Panel file not found: ${panelPath}`);
    }
  }

  if (vehConfig.sound) {
    const soundPath = resolveRelativePath(vehiclePath, vehConfig.sound);
    if (vfs.has(soundPath)) {
      const sndText = await vfs.readText(soundPath);
      sound = parseVehicleSoundText(sndText.text, soundPath);
    } else {
      warnings.push(`Sound file not found: ${soundPath}`);
    }
  }

  if (vehConfig.motorNoise) {
    const mnPath = resolveRelativePath(vehiclePath, vehConfig.motorNoise);
    if (vfs.has(mnPath)) {
      const mnText = await vfs.readText(mnPath);
      const idx = parseMotorNoiseIndexText(mnText.text);
      const [powerVolume, powerFrequency, brakeVolume, brakeFrequency] = await Promise.all([
        loadOptionalMotorCsv(vfs, mnPath, idx.powerVolumePath, warnings),
        loadOptionalMotorCsv(vfs, mnPath, idx.powerFrequencyPath, warnings),
        loadOptionalMotorCsv(vfs, mnPath, idx.brakeVolumePath, warnings),
        loadOptionalMotorCsv(vfs, mnPath, idx.brakeFrequencyPath, warnings),
      ]);
      motorNoise = { powerVolume, powerFrequency, brakeVolume, brakeFrequency };
    } else {
      warnings.push(`MotorNoise file not found: ${mnPath}`);
    }
  }

  return {
    vehiclePath,
    parameters,
    performance,
    panel,
    sound,
    motorNoise,
    warnings,
  };
}
