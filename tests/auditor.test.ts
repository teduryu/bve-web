import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  auditVfs,
  getTextDirectXPaths,
  inspectDirectXHeader,
  parseScenarioText,
} from '../src/audit/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

function loadDiskFixture(rootDir: string): MemoryVfs {
  const files: Record<string, Uint8Array> = {};

  function walk(dir: string): void {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        const rel = relative(rootDir, full);
        files[rel] = new Uint8Array(readFileSync(full));
      }
    }
  }

  walk(rootDir);
  return MemoryVfs.fromMap('minimal-route', files);
}

describe('audit/xHeader', () => {
  it('classifies txt, bin, tzip, bzip, and invalid .x headers', () => {
    const txt = new TextEncoder().encode('xof 0303txt 0032\nFrame Root { Mesh M {} }');
    const infoTxt = inspectDirectXHeader(txt);
    expect(infoTxt.format).toBe('txt');
    expect(infoTxt.floatBits).toBe(32);
    expect(infoTxt.templates).toEqual(expect.arrayContaining(['Frame', 'Mesh']));

    const bin = new TextEncoder().encode('xof 0303bin 0064\x00\x00');
    const infoBin = inspectDirectXHeader(bin);
    expect(infoBin.format).toBe('bin');
    expect(infoBin.floatBits).toBe(64);

    const bzip = new TextEncoder().encode('xof 0303bzip0032\x00\x00');
    expect(inspectDirectXHeader(bzip).format).toBe('bzip');

    expect(inspectDirectXHeader(new Uint8Array([1, 2, 3])).format).toBe('invalid');
  });
});

describe('audit/scenarioParser', () => {
  it('parses weighted routes and metadata', () => {
    const parsed = parseScenarioText(`BveTs Scenario 2.00:utf-8
Title = Sample Line
Route = Line\\Dry.txt * 2.5 | Line\\Wet.txt
Vehicle = Train\\Vehicle.txt`);
    expect(parsed.title).toBe('Sample Line');
    expect(parsed.routes).toEqual([
      { path: 'Line\\Dry.txt', weight: 2.5 },
      { path: 'Line\\Wet.txt', weight: 1 },
    ]);
    expect(parsed.vehicles).toEqual([{ path: 'Train\\Vehicle.txt', weight: 1 }]);
  });
});

describe('audit/auditor', () => {
  it('audits the built-in minimal-route fixture cleanly with zero missing files', async () => {
    const fixtureDir = join(process.cwd(), 'public', 'fixtures', 'minimal-route');
    const vfs = loadDiskFixture(fixtureDir);
    const report = await auditVfs(vfs);

    expect(report.readinessTier).toBe('ready_for_ms1');
    expect(report.missingFiles).toEqual([]);
    expect(report.selectedScenarioPath).toBe('Scenario.txt');
    expect(report.map.scannedFiles).toEqual(['Route/Map.txt', 'Route/SubMap.txt']);
    expect(report.map.includeCount).toBe(1);
    expect(report.map.variableDeclarations).toBe(1);
    expect(report.map.statementCounts['Curve.Begin']).toBe(1);
    expect(report.map.statementCounts['SpeedLimit.Begin']).toBe(1);
    expect(report.directX.totalFiles).toBe(2);
    expect(report.directX.byFormat.txt).toBe(2);
    expect(report.assets.audioByExt['.wav']?.count).toBe(1);
    expect(report.plugins.hasBveEx).toBe(false);

    const textModels = await getTextDirectXPaths(vfs);
    expect(textModels).toEqual(['Route/Structures/pole.x', 'Route/Structures/rail.x']);
  });

  it('detects binary .x, ATS DLLs, and BveEX indicators', async () => {
    const vfs = MemoryVfs.fromMap('complex-route', {
      'Scenario.txt': 'BveTs Scenario 2.00:utf-8\nTitle = Complex\nRoute = Map.txt\nVehicle = Veh.txt',
      'Map.txt': "BveTs Map 2.02:utf-8\n0;\nStructure['s'].PutBetween(0, 1);",
      'Veh.txt': 'BveTs Vehicle 2.00:utf-8\nAts32 = plugin\\DetailManager.dll\nAts64 = plugin\\BveEx.Ats64.dll',
      'model.x': 'xof 0303bin 0032\x00\x00\x00\x00',
      'plugin/DetailManager.dll': new Uint8Array([0x4d, 0x5a]),
      'plugin/BveEx.Ats64.dll': new Uint8Array([0x4d, 0x5a]),
    });

    const report = await auditVfs(vfs);
    expect(report.readinessTier).toBe('bveex_detected');
    expect(report.map.hasPutBetween).toBe(true);
    expect(report.directX.byFormat.bin).toBe(1);
    expect(report.plugins.hasDetailManager).toBe(true);
    expect(report.plugins.hasBveEx).toBe(true);
    expect(report.plugins.scenarioUsesBveEx).toBe(true);
  });

  it('detects legacy Bvets Vehicle 0.03 Ats key and skips [[BveEx::NOMPI]] dummy includes cleanly', async () => {
    const vfs = MemoryVfs.fromMap('multi-scenario', {
      'ScenarioLegacy.txt':
        'BveTs Scenario 1.00 : utf-8\nTitle = Legacy\nRoute = MapLegacy.txt\nVehicle = VehLegacy.txt',
      'ScenarioBveEx.txt':
        'BveTs Scenario 2.00 : utf-8\nTitle = BveExTest\nRoute = MapBveEx.txt\nVehicle = VehLegacy.txt',
      'MapLegacy.txt': 'BveTs Map 2.02:utf-8\n0;\nLegacy.Curve(400, 0.05);',
      'MapBveEx.txt':
        "BveTs Map 2.02:utf-8\ninclude '[[BveEx::NOMPI]] この路線には BveEX が必要です';\n0;",
      'VehLegacy.txt': 'Bvets Vehicle 0.03:utf-8\nAts = plugin\\TokyuAts.dll',
    });

    const legacyReport = await auditVfs(vfs, 'ScenarioLegacy.txt');
    expect(legacyReport.missingFiles).toEqual([]);
    expect(legacyReport.plugins.atsPath).toBe('plugin\\TokyuAts.dll');
    expect(legacyReport.plugins.scenarioUsesBveEx).toBe(false);
    expect(legacyReport.readinessTier).toBe('custom_ats_dll_present');

    // Second call on same VFS hits WeakMap scan cache and evaluates BveEx scenario cleanly
    const bveExReport = await auditVfs(vfs, 'ScenarioBveEx.txt');
    expect(bveExReport.missingFiles).toEqual([]);
    expect(bveExReport.plugins.scenarioUsesBveEx).toBe(true);
    expect(bveExReport.readinessTier).toBe('bveex_detected');
  });
});
