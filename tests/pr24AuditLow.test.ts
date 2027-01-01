import { describe, expect, it } from 'vitest';
import { parseScenarioText } from '../src/audit/scenarioParser.ts';
import { parseRouteMapFromVfs } from '../src/parsers/map/index.ts';
import { RouteAlignment } from '../src/route/alignment.ts';
import { expandRoutePlacements } from '../src/route/placements.ts';
import { tokenizeDirectX } from '../src/parsers/directx/tokenizer.ts';
import { parseVehicleParametersText, loadVehicleFromVfs, parsePanelText } from '../src/parsers/vehicle/index.ts';
import { evaluatePanelSubject, quantizeGaugeValue } from '../src/render/cabPanelRenderer.ts';
import { SignalManager } from '../src/sim/safety/signalManager.ts';
import { StandardSafetyPlugin } from '../src/sim/safety/standardPlugin.ts';
import { detectSafetyPanelMapper, GenericSafetyPanelMapper, TokyuCsAtcPanelMapper } from '../src/sim/safety/panelMappers.ts';
import { StationController } from '../src/sim/stationController.ts';
import { AiTrainManager } from '../src/sim/aiTrainManager.ts';
import { MemoryVfs } from '../src/vfs/index.ts';
import type { TrainTelemetrySnapshot } from '../src/sim/trainPhysics.ts';

function makeVfs(entries: Record<string, string | Uint8Array>, label = 'test-vfs'): MemoryVfs {
  return MemoryVfs.fromMap(label, entries);
}

describe('PR #24: Low audit hardening (L-01..L-22)', () => {
  it('L-01/L-02/L-03/L-04: quoted scenario metadata, include $var, asin cant roll, drift-free repeater', async () => {
    const scen = parseScenarioText(
      'BveTs Scenario 2.00\nTitle = "Rapid #1 ; Express"\nRoute = map.txt\n',
    );
    expect(scen.title).toBe('"Rapid #1 ; Express"');

    const vfs = makeVfs({
      'sub.txt': "Bvets Map 2.02\nStructure['p'].Put(0, 1, 0, 0, 0, 0, 0, 0, 0);\n",
      'map.txt': [
        'Bvets Map 2.02',
        "$part = 'sub.txt';",
        '0;',
        'Curve.Begin(400, 0.16);',
        'include $part;',
        "Structure.Load('st.csv');",
        "Repeater['r'].Begin0(0, 0, 0, 0.3, 'p');",
        '30;',
        "Repeater['r'].End();",
      ].join('\n'),
      'st.csv': 'BveTs Structure List 2.00\np, p.x\n',
    });

    const map = await parseRouteMapFromVfs(vfs, 'map.txt');
    expect(map.placements).toHaveLength(1);

    const alignment = new RouteAlignment(map);
    const pose = alignment.sampleOwnPose(10);
    expect(pose.roll).toBeCloseTo(Math.asin(0.16 / alignment.gauge), 6);

    const expanded = expandRoutePlacements(map);
    expect(expanded.repeaterInstanceCount).toBeGreaterThan(10);
    // Explicit Put at 0m + repeater instances at 0, 0.3, 0.6, ..., 3.0m
    const atThree = expanded.items.find((it) => Math.abs(it.distance - 3.0) < 1e-6);
    expect(atThree).toBeDefined();
    expect(atThree!.distance).toBe(3.0);
  });

  it('L-05: DirectX text tokenizer preserves non-ASCII Japanese identifiers', () => {
    const tokens = tokenizeDirectX('Material 鋼鉄材質 { 1.0; 1.0; 1.0; 1.0;; }');
    expect(tokens[0]?.kind).toBe('ident');
    expect(tokens[0]?.value).toBe('Material');
    expect(tokens[1]?.kind).toBe('ident');
    expect(tokens[1]?.value).toBe('鋼鉄材質');
  });

  it('L-11/L-12/L-13/L-14: MR hysteresis ordering, loader warnings, parsePair blanks, csc alias, strict ats regex, inverted gauge clamp', async () => {
    const params = parseVehicleParametersText(
      [
        'BveTs Vehicle Parameters 2.00',
        '[Compressor]',
        'LowerPressure = 820000',
        'UpperPressure = 700000',
        '[MainCircuit]',
        'DelayUp = 0.42',
      ].join('\n'),
    );
    expect(params.compressorLowerPa).toBeLessThan(params.compressorUpperPa);
    expect(params.powerLeverDelaySec).toBeCloseTo(0.42, 5);

    const vfs = makeVfs({
      'Veh/Vehicle.txt': 'BveTs Vehicle 2.00\nPerformanceCurve = Perf.txt\n',
      'Veh/Perf.txt': 'BveTs Vehicle Performance 2.00\n[Power]\nCurrent = MissingCurrent.csv\n',
    });
    const loaded = await loadVehicleFromVfs(vfs, 'Veh/Vehicle.txt');
    expect(loaded.warnings.some((w) => w.includes('MissingCurrent.csv'))).toBe(true);

    // parsePair ignores blank tokens instead of coercing "" -> 0
    const panel = parsePanelText(
      ['BveTs Instrument Panel 2.01', '[This]', 'Center = , 400'].join('\n'),
      'panel.txt',
    );
    expect(panel.base.centerX).toBe(512);
    expect(panel.base.centerY).toBe(400);

    // quantizeGaugeValue clamps inverted min > max
    expect(quantizeGaugeValue(7, 100, 5, 10)).toBe(5);

    // evaluatePanelSubject: 'csc' alias works, 'ats0foo' rejected
    const mockTelemetry = {
      constSpeedActive: true,
      holdingBrakeActive: false,
      atsPanel: new Int32Array([7, 0, 0]),
    } as unknown as TrainTelemetrySnapshot;
    expect(evaluatePanelSubject('csc', mockTelemetry)).toBe(1);
    expect(evaluatePanelSubject('ats0', mockTelemetry)).toBe(7);
    expect(evaluatePanelSubject('ats0foo', mockTelemetry)).toBe(0);
  });

  it('L-15/L-16/L-18/L-19/L-20: CS-ATC stop aspect 10, ATS-P Type 4 latch, panel mapper strictness, station terminus & door guard, AI despawn', async () => {
    // SignalManager recognizes CS-ATC stop aspect 10
    const vfs = makeVfs({
      'map.txt': [
        'Bvets Map 2.02',
        '200;',
        'Section.Begin(10, 12, 14);',
        '250;',
        'PreTrain.Pass(00:00:00);',
        '800;',
        'PreTrain.Pass(00:01:00);',
      ].join('\n'),
    });
    const map = await parseRouteMapFromVfs(vfs, 'map.txt');
    const sm = new SignalManager(map);
    const step0 = sm.step(50, 0);
    expect(step0.distanceToStopSignalM).toBeCloseTo(150, 4);

    // StandardSafetyPlugin keeps Type 4 atspImmediateStop latched across signal clear
    const plugin = new StandardSafetyPlugin();
    plugin.setMode('ATS-P');
    plugin.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 6, cars: 4 });
    plugin.initialize(0);
    plugin.setBeaconData({ type: 4, signal: 0, distance: 0, optional: 0 });
    plugin.setSignal(4);
    const out = plugin.elapse(
      {
        location: 100,
        speed: 40,
        timeMs: 1000,
        bcPressure: 0,
        mrPressure: 800,
        erPressure: 490,
        bpPressure: 490,
        sapPressure: 0,
        current: 0,
      },
      new Int32Array(256),
      new Int32Array(256),
    );
    expect(out.brake).toBe(8); // Still EB latched despite signal clearing

    // Panel mapper does not false-positive on a lone ats51
    const singleAts51 = parsePanelText(
      ['BveTs Instrument Panel 2.01', '[PilotLamp]', 'Subject = ats51', 'Location = 0, 0', 'DaytimeImage = a.png'].join('\n'),
      'p.txt',
    );
    expect(detectSafetyPanelMapper(singleAts51)).toBeInstanceOf(GenericSafetyPanelMapper);

    const tokyuPanel = parsePanelText(
      [
        'BveTs Instrument Panel 2.01',
        '[PilotLamp]',
        'Subject = ats51',
        'Location = 0, 0',
        'DaytimeImage = a.png',
        '[PilotLamp]',
        'Subject = ats101',
        'Location = 10, 0',
        'DaytimeImage = b.png',
      ].join('\n'),
      'p.txt',
    );
    expect(detectSafetyPanelMapper(tokyuPanel)).toBeInstanceOf(TokyuCsAtcPanelMapper);

    // StationController: resetToDistance past last station enters completed
    const sc = new StationController([
      {
        stationKey: 'st1',
        name: 'Term',
        distance: 500,
        defaultTimeSec: 20,
        arrivalTimeSec: 60,
        departureTimeSec: 80,
        doorSide: -1,
        marginMin: -5,
        marginMax: 5,
        isPass: false,
        stoppageTimeSec: 20,
        alightingTimeSec: 5,
        doorReopenProb: 0,
        stuckInDoorProb: 0,
        arrivalSoundKey: null,
        departureSoundKey: null,
      },
    ]);
    sc.resetToDistance(600);
    expect(sc.getHudSnapshot(600).phase).toBe('completed');

    // AiTrainManager despawns forward train far past final stop
    const ai = new AiTrainManager([
      {
        key: 'fwd1',
        filePath: 'fwd1.txt',
        enableTimeSec: 0,
        trackKey: '0',
        direction: 1,
        cars: [{ distance: 0, z: 0, span: 20, structureKey: 'car' }],
        stops: [{ distance: 100, stopDurationSec: 0, maxSpeedKmh: 90, accelKmhPerSec: 3.6, decelKmhPerSec: 3.6 }],
        sounds3D: [],
      },
    ]);
    ai.step(0.1, 0, 0);
    // Advance player far behind/ahead after train passes stop 100m
    for (let i = 0; i < 600; i++) {
      ai.step(0.1, 0, 0);
    }
    const visibleAfterFar = ai.step(0.1, 0, 0);
    expect(visibleAfterFar).toHaveLength(0);
  });
});
