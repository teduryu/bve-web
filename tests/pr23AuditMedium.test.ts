import { describe, expect, it } from 'vitest';
import { resolveRelativePath } from '../src/vfs/path.ts';
import { decodeBveText } from '../src/vfs/encoding.ts';
import { MemoryVfs } from '../src/vfs/vfs.ts';
import { parseWeightedPaths } from '../src/audit/scenarioParser.ts';
import { auditVfs } from '../src/audit/index.ts';
import { parseRouteMapFromVfs } from '../src/parsers/map/index.ts';
import { RouteAlignment } from '../src/route/alignment.ts';
import { buildThreeGroupFromDirectX } from '../src/render/xMeshBuilder.ts';
import type { DirectXSceneIR } from '../src/parsers/directx/types.ts';
import { deformPutBetweenVertex } from '../src/render/routeTransform.ts';
import {
  createDefaultPerformanceTable,
  createDefaultVehicleParameters,
  parseCurrentTableCsv,
  parsePanelText,
  parsePerformanceParamsCsv,
} from '../src/parsers/vehicle/index.ts';
import { TrainPhysicsEngine } from '../src/sim/trainPhysics.ts';
import { stepNeedleSpring } from '../src/render/cabPanelRenderer.ts';
import { SignalManager } from '../src/sim/safety/signalManager.ts';
import { StandardSafetyPlugin } from '../src/sim/safety/standardPlugin.ts';
import { AtsKey } from '../src/sim/safety/types.ts';
import { mapGamepadToNotches, mapKeyboardEventToBveAction } from '../src/sim/safety/inputMapper.ts';
import { StationController } from '../src/sim/stationController.ts';
import { AiTrainManager } from '../src/sim/aiTrainManager.ts';
import { collectCrossedDistanceEvents } from '../src/audio/trainAudioEngine.ts';
import type { ParsedRouteMap } from '../src/parsers/map/types.ts';

function makeVfs(entries: Record<string, string | Uint8Array>, label = 'test-vfs'): MemoryVfs {
  return MemoryVfs.fromMap(label, entries);
}

describe('PR #23: Medium audit hardening (M-01..M-42)', () => {
  it('M-01/M-02/M-05: resolveRelativePath rooted paths, decodeBveText stale header fallback, weighted zero exclusion', () => {
    expect(resolveRelativePath('Scenarios/Line/Map.txt', '/Common/Rail.x')).toBe('Common/Rail.x');
    expect(resolveRelativePath('Scenarios/Line/Map.txt', 'C:\\Assets\\Pole.x')).toBe('Assets/Pole.x');

    // UTF-8 Japanese text erroneously tagged with :shift_jis falls back cleanly to strict UTF-8
    const utf8Bytes = new TextEncoder().encode('Bvets Map 2.02:shift_jis\n# 渋谷駅テスト\n0;\n');
    const decoded = decodeBveText(utf8Bytes);
    expect(decoded.text).toContain('渋谷駅テスト');

    // Weight 0 and negative weights are excluded
    const weighted = parseWeightedPaths('RouteA.txt * 2 | RouteB.txt * 0 | RouteC.txt * -1 | RouteD.txt');
    expect(weighted.map((w) => w.path)).toEqual(['RouteA.txt', 'RouteD.txt']);
  });

  it('M-04: auditor preserves # inside quoted paths and checks all weighted routes', async () => {
    const vfs = makeVfs({
      'Demo.txt': [
        'BveTs Scenario 2.00',
        'Route = Routes/MapA.txt * 1 | Routes/MapB.txt * 1',
        'Vehicle = Train/Vehicle.txt',
      ].join('\n'),
      'Routes/MapA.txt': "Bvets Map 2.02\nStructure.Load('List#1.csv');\n0;\n",
      'Routes/List#1.csv': 'BveTs Structure List 2.00\nrail, rail.x\n',
      'Routes/rail.x': 'xof 0303txt 0032\n',
      'Routes/MapB.txt': "Bvets Map 2.02\nStructure.Load('MissingList.csv');\n0;\n",
      'Train/Vehicle.txt': 'Bvets Vehicle 2.00\n',
    });

    const report = await auditVfs(vfs);
    const missingJoined = report.missingFiles.join('\n');
    expect(missingJoined).not.toContain('Routes/List');
    expect(missingJoined).toContain('MissingList.csv');
  });

  it('M-08/M-09: map parser allows non-cyclic re-include and defaults omitted Curve/Gradient args', async () => {
    const vfs = makeVfs({
      'frag.txt': "Bvets Map 2.02\nStructure['pole'].Put(0, 2, 0, 0, 0, 0, 0, 0, 0);\n",
      'map.txt': [
        'Bvets Map 2.02',
        '0;',
        'Curve.Interpolate(400, 0.08);',
        'Gradient.Interpolate(15);',
        "include 'frag.txt';",
        '100;',
        'Curve.Interpolate();',
        'Gradient.Interpolate();',
        "include 'frag.txt';",
        '200;',
      ].join('\n'),
    });

    const map = await parseRouteMapFromVfs(vfs, 'map.txt');
    expect(map.placements).toHaveLength(2);
    expect(map.placements[0]!.distance).toBe(0);
    expect(map.placements[1]!.distance).toBe(100);
    expect(map.curves.length).toBeGreaterThanOrEqual(2);
    expect(map.curves[1]!.radius).toBe(400);
    expect(map.gradients.length).toBeGreaterThanOrEqual(2);
    expect(map.gradients[1]!.gradient).toBe(15);
  });

  it('M-10/M-11: RouteAlignment shifts chord window at route end and samples lateral track pose cleanly', async () => {
    const vfs = makeVfs({
      'map.txt': ['Bvets Map 2.02', '0;', 'Curve.Begin(300, 0.05);', '500;'].join('\n'),
    });
    const map = await parseRouteMapFromVfs(vfs, 'map.txt');
    const alignment = new RouteAlignment(map);

    const endChord = alignment.sampleTrackChordPose('0', 498, 20);
    const prevChord = alignment.sampleTrackChordPose('0', 480, 20);
    expect(Number.isFinite(endChord.yaw)).toBe(true);
    expect(Math.abs(endChord.yaw - prevChord.yaw)).toBeLessThan(0.05);

    const pose = alignment.sampleTrackPose('0', 250);
    expect(Number.isFinite(pose.x)).toBe(true);
    expect(Number.isFinite(pose.yaw)).toBe(true);
  });

  it('M-14/M-15/M-16: xMeshBuilder per-material vertex alpha, normals without faceNormals, and PutBetween mirror/clamp', async () => {
    const scene: DirectXSceneIR = {
      version: '0303',
      floatBits: 32,
      encoding: 'utf-8',
      frames: [],
      materials: {},
      meshes: [
        {
          name: 'TestMesh',
          vertices: [
            0, 0, 0, 1, 0, 0, 0, 1, 0,
            2, 0, 0, 3, 0, 0, 2, 1, 0,
          ],
          faces: [
            [0, 1, 2],
            [3, 4, 5],
          ],
          normals: [
            0, 0, 1, 0, 0, 1, 0, 0, 1,
            0, 0, 1, 0, 0, 1, 0, 0, 1,
          ],
          faceNormals: [], // Missing faceNormals falls back to vertex indices
          textureCoords: null,
          vertexColors: [
            { index: 0, r: 1, g: 1, b: 1, a: 1 },
            { index: 1, r: 1, g: 1, b: 1, a: 1 },
            { index: 2, r: 1, g: 1, b: 1, a: 1 },
            { index: 3, r: 1, g: 1, b: 1, a: 0.5 },
            { index: 4, r: 1, g: 1, b: 1, a: 0.5 },
            { index: 5, r: 1, g: 1, b: 1, a: 0.5 },
          ],
          materials: [
            { name: 'm0', faceColor: [1, 1, 1, 1], power: 0, specularColor: [0, 0, 0], emissiveColor: [0, 0, 0], textureFilename: null },
            { name: 'm1', faceColor: [1, 1, 1, 1], power: 0, specularColor: [0, 0, 0], emissiveColor: [0, 0, 0], textureFilename: null },
          ],
          faceMaterialIndices: [0, 1],
        },
      ],
      warnings: [],
    };

    const built = await buildThreeGroupFromDirectX(scene);
    // R2-L08: Mixed opaque + vertex-alpha translucent sub-groups split into two child meshes
    expect(built.group.children).toHaveLength(2);
    const opaqueMat = (built.group.children[0] as unknown as { material: { transparent: boolean } }).material;
    const blendMat = (built.group.children[1] as unknown as { material: { transparent: boolean } }).material;
    expect(opaqueMat.transparent).toBe(false);
    expect(blendMat.transparent).toBe(true);

    // PutBetween preserves negative ratioX mirroring and clamps u on flag === 0
    const [mx] = deformPutBetweenVertex(1, 0, -10, {
      span: 10,
      startRelX: 2,
      startRelY: 0,
      endRelX: -2,
      endRelY: 0,
      flag: 0,
    });
    expect(mx).toBeLessThan(0);

    const [cx, cy] = deformPutBetweenVertex(1, 2, -25, {
      span: 10,
      startRelX: 1,
      startRelY: 0,
      endRelX: 3,
      endRelY: 4,
      flag: 0,
    });
    // u clamped to 1.0 (not extrapolated to 2.5), so ratioX = 3 and offsetY = 4
    expect(cx).toBeCloseTo(3, 4);
    expect(cy).toBeCloseTo(6, 4);
  });

  it('M-22/M-23/M-26: blank CSV cells not coerced to 0, two-handle BrakePriority=false, and NaturalFreq=0 instant needle', () => {
    const currents = parseCurrentTableCsv('0, 100, , 300\n50, 80, 120, 200\n');
    expect(currents.rows[0]!.forcesN[0]).toBe(100);
    // Blank cell at row 0 notch 2 is NOT coerced to 0; it inherits/interpolates non-zero value (120)
    expect(currents.rows[0]!.forcesN[1]).toBe(120);
    expect(currents.rows[0]!.forcesN[2]).toBe(300);

    const perfParams = parsePerformanceParamsCsv('10, , 20\n');
    expect(perfParams.rows[0]!.values).toEqual({ col2: 20 });

    // Two-handle cab (brakePriority: false): simultaneous power + brake keeps power traction active
    const params = createDefaultVehicleParameters();
    params.brakePriority = false;
    const engine = new TrainPhysicsEngine({
      parameters: params,
      performance: createDefaultPerformanceTable(),
    });
    engine.reset(0, true);
    engine.setReverser(1);
    engine.setBrakeNotch(2);
    engine.setPowerNotch(3);
    let snap = engine.step(0.05, 0, 0);
    for (let i = 0; i < 20; i++) snap = engine.step(0.05, 0, 0);
    expect(snap.powerNotch).toBe(3);
    expect(snap.brakeNotch).toBe(2);
    expect(snap.currentA).toBeGreaterThan(0);

    // Panel2 NaturalFreq = 0 and Step = 0 preserved
    const panel = parsePanelText(
      [
        'Bvets Vehicle Panel 2.00',
        '[Needle]',
        'Subject = kmph',
        'Location = 100, 100',
        'DaytimeImage = needle.png',
        'NaturalFreq = 0',
        'InitialAngle = -120',
        'LastAngle = 120',
        'Minimum = 0',
        'Maximum = 120',
        '[DigitalGauge]',
        'Subject = bc',
        'Location = 200, 200',
        'Radius = 32',
        'Color = #00ff00',
        'InitialAngle = -120',
        'LastAngle = 120',
        'Minimum = 0',
        'Maximum = 400',
        'Step = 0',
      ].join('\n'),
      'Panel2.txt',
    );
    const needle = panel.elements.find((e) => e.kind === 'needle');
    const gauge = panel.elements.find((e) => e.kind === 'digital_gauge');
    expect(needle && needle.kind === 'needle' ? needle.naturalFreq : -1).toBe(0);
    expect(gauge && gauge.kind === 'digital_gauge' ? gauge.step : -1).toBe(0);

    const instant = stepNeedleSpring({ angleRad: 0, angularVel: 5 }, 1.25, 0, 0.5, 0.016);
    expect(instant.angleRad).toBeCloseTo(1.25, 6);
    expect(instant.angularVel).toBe(0);
  });

  it('M-30/M-31/M-32/M-33: SignalManager first-section & reverse beacon & StandardSafetyPlugin 1000m pattern', async () => {
    const vfs = makeVfs({
      'map.txt': [
        'Bvets Map 2.02',
        '150;',
        'Beacon.Put(3, 1, 10);',
        '200;',
        'Section.Begin(0, 2, 4);',
        '250;',
        'PreTrain.Pass(00:00:00);',
        '1000;',
        'PreTrain.Pass(00:01:00);',
        '600;',
        'Section.Begin(0, 2, 4);',
      ].join('\n'),
    });
    const map: ParsedRouteMap = await parseRouteMapFromVfs(vfs, 'map.txt');

    const sm = new SignalManager(map);
    // Before sections[0] at 200m, should still detect stop signal at 200m
    const s0 = sm.step(50, 0);
    expect(s0.distanceToStopSignalM).toBeCloseTo(150, 4);

    // Cross beacon forward at 150m
    const s1 = sm.step(160, 0);
    expect(s1.triggeredBeacons).toHaveLength(1);
    expect(s1.triggeredBeacons[0]!.type).toBe(3);

    // Cross beacon in reverse
    const s2 = sm.step(140, 0);
    expect(s2.triggeredBeacons).toHaveLength(1);
    expect(s2.triggeredBeacons[0]!.type).toBe(3);

    // StandardSafetyPlugin: 900m ahead stop signal engages ATS-P pattern
    const plugin = new StandardSafetyPlugin();
    plugin.setMode('ATS-P');
    plugin.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 6, cars: 4 });
    plugin.initialize(0);
    plugin.setExternalContext({ routeSpeedLimitKmh: 120, distanceToStopSignalM: 900, stationInRange: false });
    const panel = new Int32Array(256);
    const sound = new Int32Array(256);
    plugin.elapse(
      {
        location: 0,
        speed: 120,
        timeMs: 1000,
        bcPressure: 0,
        mrPressure: 800,
        erPressure: 490,
        bpPressure: 490,
        sapPressure: 0,
        current: 0,
      },
      panel,
      sound,
    );
    expect(plugin.getHudState().patternSpeedKmh).not.toBeNull();
    plugin.setMode('ATS-SN');
    expect(plugin.getMode()).toBe('ATS-SN');
    expect(AtsKey.S).toBe(0);
  });

  it('M-35/M-36/M-37/M-38: input modifier guard, StationController marginMax, AI train slowdown, distance=0 audio trigger', () => {
    expect(mapKeyboardEventToBveAction({ key: 'a', code: 'KeyA', ctrlKey: true })).toBeNull();
    expect(mapKeyboardEventToBveAction({ key: 'a', code: 'KeyA' })).toEqual({ kind: 'master_step', delta: -1 });

    const gp = mapGamepadToNotches([0, Number.NaN], [], { powerNotches: 4, brakeNotches: 7 }, 1.5);
    expect(gp.powerNotch).toBe(0);
    expect(gp.brakeNotch).toBe(0);

    // StationController triggers overrun immediately past marginMax (no +2m dead zone)
    const sc = new StationController([
      {
        stationKey: 'st1',
        name: 'Test St',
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
    sc.step(0.1, 506, 0, true); // 6m past stop (> 5m marginMax)
    expect(sc.getHudSnapshot(506).phase).toBe('overrun');

    // AI train decelerates ahead of pass-through speed reduction even with decel = 0 fallback
    const ai = new AiTrainManager([
      {
        key: 'ai1',
        filePath: 'ai1.txt',
        enableTimeSec: 0,
        trackKey: '0',
        direction: 1,
        cars: [{ distance: 0, z: 0, span: 20, structureKey: 'car' }],
        stops: [
          { distance: 0, stopDurationSec: 0, maxSpeedKmh: 90, accelKmhPerSec: 3.6, decelKmhPerSec: 0 },
          { distance: 400, stopDurationSec: 0, maxSpeedKmh: 36, accelKmhPerSec: 3.6, decelKmhPerSec: 3.6 },
        ],
        sounds3D: [],
      },
    ]);
    let reachedSlowdown = false;
    let prevDist = 0;
    for (let i = 0; i < 400; i++) {
      const cars = ai.step(0.1, 200, 0);
      const c = cars[0];
      if (c) {
        const speedKmh = ((c.distanceM - prevDist) / 0.1) * 3.6;
        prevDist = c.distanceM;
        if (c.distanceM >= 350 && c.distanceM < 395 && speedKmh < 85) {
          reachedSlowdown = true;
          break;
        }
      }
    }
    expect(reachedSlowdown).toBe(true);

    // distance = 0 trigger fires when includeStart = true
    const events = [{ distance: 0, id: 'start' }, { distance: 10, id: 'mid' }];
    expect(collectCrossedDistanceEvents(events, 0, 5, 25, true).map((e) => e.id)).toEqual(['start']);
    expect(collectCrossedDistanceEvents(events, 0, 5, 25, false)).toEqual([]);
  });
});
