import { parseVehicleConfigText } from '../../audit/scenarioParser.ts';
import { resolveRelativePath, type VirtualFileSystem } from '../../vfs/index.ts';
import { parsePanelText } from './panel.ts';
import { createDefaultVehicleParameters, parseVehicleParametersText } from './parameters.ts';
import {
  createDefaultPerformanceTable,
  parseForceTableCsv,
  parsePerformanceIndexText,
} from './performance.ts';
import type { LoadedVehicleSpec, PanelConfig } from './types.ts';

/**
 * Loads a complete BVE 5/6 vehicle definition (`Vehicle 0.03 / 2.00`, `Parameters`,
 * `PerformanceCurve`, and `Panel`) from a `VirtualFileSystem`.
 */
export async function loadVehicleFromVfs(
  vfs: VirtualFileSystem,
  vehiclePath: string,
): Promise<LoadedVehicleSpec> {
  const warnings: string[] = [];
  let parameters = createDefaultVehicleParameters();
  let performance = createDefaultPerformanceTable();
  let panel: PanelConfig | null = null;

  if (!vfs.has(vehiclePath)) {
    warnings.push(`Vehicle file not found: ${vehiclePath}`);
    return { vehiclePath, parameters, performance, panel, warnings };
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

  return {
    vehiclePath,
    parameters,
    performance,
    panel,
    warnings,
  };
}
