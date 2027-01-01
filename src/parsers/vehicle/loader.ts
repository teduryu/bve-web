import { parseVehicleConfigText } from '../../audit/scenarioParser.ts';
import { resolveRelativePath, type VirtualFileSystem } from '../../vfs/index.ts';
import { parsePanelText } from './panel.ts';
import { createDefaultVehicleParameters, parseVehicleParametersText } from './parameters.ts';
import {
  createDefaultPerformanceTable,
  parseCurrentTableCsv,
  parseForceTableCsv,
  parsePerformanceIndexText,
  parsePerformanceParamsCsv,
} from './performance.ts';
import {
  parseMotorNoiseIndexText,
  parseMotorNoiseTableCsv,
  parseVehicleSoundText,
} from './sound.ts';
import type {
  ForceCurveRow,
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

async function loadOptionalForceCsv(
  vfs: VirtualFileSystem,
  basePath: string,
  relPath: string | null,
  warnings?: string[],
): Promise<ForceCurveRow[]> {
  if (!relPath) return [];
  const resolved = resolveRelativePath(basePath, relPath);
  if (!vfs.has(resolved)) {
    warnings?.push(`PerformanceCurve referenced CSV not found: ${resolved}`);
    return [];
  }
  const csv = await vfs.readText(resolved);
  return parseForceTableCsv(csv.text);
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
  const performance = createDefaultPerformanceTable();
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
        performance.brakeForce = await loadOptionalForceCsv(vfs, perfPath, idx.brakeForcePath, warnings);
      }
      if (idx.powerCurrentPath) {
        const pcPath = resolveRelativePath(perfPath, idx.powerCurrentPath);
        if (vfs.has(pcPath)) {
          const csv = await vfs.readText(pcPath);
          const parsed = parseCurrentTableCsv(csv.text);
          performance.powerCurrent = parsed.rows;
          performance.powerCurrentCircuits = parsed.circuits;
        } else {
          warnings.push(`PowerCurrent CSV not found: ${pcPath}`);
        }
      }
      if (idx.brakeCurrentPath) {
        const bcPath = resolveRelativePath(perfPath, idx.brakeCurrentPath);
        if (vfs.has(bcPath)) {
          const csv = await vfs.readText(bcPath);
          const parsed = parseCurrentTableCsv(csv.text);
          performance.brakeCurrent = parsed.rows;
          performance.brakeCurrentCircuits = parsed.circuits;
        } else {
          warnings.push(`BrakeCurrent CSV not found: ${bcPath}`);
        }
      }
      performance.powerForceMax = await loadOptionalForceCsv(vfs, perfPath, idx.powerForceMaxPath, warnings);
      performance.brakeForceMax = await loadOptionalForceCsv(vfs, perfPath, idx.brakeForceMaxPath, warnings);
      performance.powerCurrentMax = await loadOptionalForceCsv(vfs, perfPath, idx.powerCurrentMaxPath, warnings);
      performance.brakeCurrentMax = await loadOptionalForceCsv(vfs, perfPath, idx.brakeCurrentMaxPath, warnings);
      performance.powerCurrent0 = await loadOptionalForceCsv(vfs, perfPath, idx.powerCurrent0Path, warnings);
      performance.brakeCurrent0 = await loadOptionalForceCsv(vfs, perfPath, idx.brakeCurrent0Path, warnings);
      const loadParamsCsv = async (rel: string | null) => {
        if (!rel) return null;
        const pCsvPath = resolveRelativePath(perfPath, rel);
        if (!vfs.has(pCsvPath)) {
          warnings.push(`Performance Params CSV not found: ${pCsvPath}`);
          return null;
        }
        const csv = await vfs.readText(pCsvPath);
        return parsePerformanceParamsCsv(csv.text);
      };
      performance.params = await loadParamsCsv(idx.paramsPath);
      performance.powerParams = idx.powerParamsPath
        ? await loadParamsCsv(idx.powerParamsPath)
        : performance.params;
      performance.brakeParams = idx.brakeParamsPath
        ? await loadParamsCsv(idx.brakeParamsPath)
        : performance.params;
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
