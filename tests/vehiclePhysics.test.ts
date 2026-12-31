import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  loadVehicleFromVfs,
  parsePanelText,
  parseVehicleParametersText,
} from '../src/parsers/vehicle/index.ts';
import { evaluatePanelSubject, stepNeedleSpring } from '../src/render/cabPanelRenderer.ts';
import { TrainPhysicsEngine } from '../src/sim/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

function loadDirToVfs(rootDir: string, label: string): MemoryVfs {
  const fileMap: Record<string, Uint8Array> = {};
  function walk(dir: string, prefix: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        fileMap[rel] = new Uint8Array(fs.readFileSync(full));
      }
    }
  }
  walk(rootDir, '');
  return MemoryVfs.fromMap(label, fileMap);
}

describe('MS2 Vehicle Parsers & Panel', () => {
  it('loads public minimal-route vehicle fixture (Vehicle 2.00 + Parameters + PowerForce + Panel)', async () => {
    const fixtureDir = path.resolve(process.cwd(), 'public/fixtures/minimal-route');
    const vfs = loadDirToVfs(fixtureDir, 'minimal-route');

    const spec = await loadVehicleFromVfs(vfs, 'Vehicle/Vehicle.txt');
    expect(spec.warnings).toEqual([]);
    expect(spec.parameters.motorcarCount).toBeGreaterThan(0);
    expect(spec.performance.powerForce.length).toBeGreaterThan(0);
    expect(spec.panel).not.toBeNull();
    expect(spec.panel!.elements.length).toBeGreaterThan(0);
  });

  it('parses BveTs Vehicle Parameters 2.01 ([OneLeverCab], [ECB], [Dynamics], [ViewPoint])', () => {
    const text = [
      'Bvets Vehicle Parameters 2.01',
      'FirstCar = T',
      '[OneLeverCab]',
      'BrakeNotchCount = 7',
      'PowerNotchCount = 4',
      'AtsCancelNotch = 5',
      'ReverserText = 後, 切, 前',
      'PowerNotchText = 切, P1, P2, P3, P4',
      'BrakeNotchText = 切, B1, B2, B3, B4, B5, B6, B7, EB',
      '[Dynamics]',
      'MotorcarWeight = 33300',
      'MotorcarCount = 4',
      'TrailerWeight = 25625',
      'TrailerCount = 4',
      'CarLength = 20',
      '[ECB]',
      'MaximumPressure = 290000',
      'PressureRates = 0, 0.214, 0.357, 0.5, 0.643, 0.786, 0.857, 1, 1.25',
      '[Compressor]',
      'UpperPressure = 780000',
      'LowerPressure = 640000',
      '[ViewPoint]',
      'X = -0.72',
      'Y = 2.53',
      'Z = -1.25',
    ].join('\n');

    const params = parseVehicleParametersText(text);
    expect(params.firstCar).toBe('T');
    expect(params.powerNotchCount).toBe(4);
    expect(params.brakeNotchCount).toBe(7);
    expect(params.reverserLabels).toEqual(['後', '切', '前']);
    expect(params.motorcarWeightKg).toBe(33300);
    expect(params.motorcarCount).toBe(4);
    expect(params.trailerWeightKg).toBe(25625);
    expect(params.trailerCount).toBe(4);
    expect(params.maxBcPressurePa).toBe(290000);
    expect(params.bcPressureRates).toHaveLength(9);
    expect(params.bcPressureRates[8]).toBeCloseTo(1.25, 4);
    expect(params.viewPoint).toEqual({ x: -0.72, y: 2.53, z: -1.25 });
  });

  it('parses BveTs Instrument Panel 2.00/2.01 and evaluates subjects', () => {
    const panelText = [
      'BveTs Instrument Panel 2.00:utf-8',
      '[This]',
      'Resolution = 900',
      'Left = -120',
      'Top = 40',
      'Right = 1204',
      'Bottom = 984',
      'DaytimeImage = this\\thisD.png',
      'TransparentColor = #0000FF',
      '[PilotLamp]',
      'Subject = door',
      'Location = 100, 200',
      'DaytimeImage = lamp\\door.png',
      'Layer = 2',
      '[Needle]',
      'Subject = kmph',
      'Location = 400, 500',
      'Origin = 65, 437',
      'Radius = 46',
      'InitialAngle = -120',
      'LastAngle = 120',
      'Minimum = 0',
      'Maximum = 120',
      'NaturalFreq = 6.3',
      'DampingRatio = 0.5',
      'Color = #FF3300',
      'Layer = 4',
      '[DigitalNumber]',
      'Subject = kmphd0',
      'Location = 300, 420',
      'Interval = 18',
      'Layer = 3',
      '[DigitalGauge]',
      'Subject = bc',
      'Location = 500, 520',
      'Radius = 40',
      'InitialAngle = -90',
      'LastAngle = 90',
      'Minimum = 0',
      'Maximum = 400',
      'Step = 5',
      'Color = 38bdf8',
      'Layer = 1',
    ].join('\n');

    const panel = parsePanelText(panelText, 'veh/panel.txt');
    expect(panel.base.resolution).toBe(900);
    expect(panel.base.daytimeImage).toBe('veh/this/thisD.png');
    expect(panel.base.transparentColor).toBe('#0000FF');
    expect(panel.elements).toHaveLength(4);
    // Sorted by layer ascending: DigitalGauge (1), PilotLamp (2), DigitalNumber (3), Needle (4)
    expect(panel.elements.map((e) => e.kind)).toEqual([
      'digital_gauge',
      'pilot_lamp',
      'digital_number',
      'needle',
    ]);

    const needle = panel.elements[3]!;
    expect(needle.kind).toBe('needle');
    if (needle.kind === 'needle') {
      expect(needle.naturalFreq).toBeCloseTo(6.3, 3);
      expect(needle.dampingRatio).toBeCloseTo(0.5, 3);
      expect(needle.color).toBe('#FF3300');
      expect(needle.originX).toBe(65);
      expect(needle.originY).toBe(437);
    }

    const engine = new TrainPhysicsEngine();
    const snap = engine.getTelemetry();
    expect(evaluatePanelSubject('true', snap)).toBe(1);
    expect(evaluatePanelSubject('false', snap)).toBe(0);
    expect(evaluatePanelSubject('kmph', snap)).toBe(0);
    expect(evaluatePanelSubject('bc', snap)).toBeGreaterThan(0);
    expect(evaluatePanelSubject('mr', snap)).toBeGreaterThan(600);
  });

  it('keeps high-NaturalFreq needle spring stable and produces underdamped inertial overshoot', () => {
    // High NaturalFreq=271 (e.g. Tokyu 9000 BC/MR gauges) must stay finite and overshoot target
    let st = { angleRad: 0, angularVel: 0 };
    let maxAngle = 0;
    for (let i = 0; i < 60; i++) {
      st = stepNeedleSpring(st, 1.0, 271, 0.3, 1 / 60);
      expect(Number.isFinite(st.angleRad)).toBe(true);
      expect(Number.isFinite(st.angularVel)).toBe(true);
      if (st.angleRad > maxAngle) maxAngle = st.angleRad;
    }
    expect(maxAngle).toBeGreaterThan(1.15); // Underdamped inertial overshoot past target 1.0
    expect(st.angleRad).toBeCloseTo(1.0, 2); // Settles cleanly near target
  });
});

describe('MS2 TrainPhysicsEngine', () => {
  it('accelerates smoothly under P4 and stops cleanly under B7 without reversing sign', () => {
    const engine = new TrainPhysicsEngine();
    engine.reset(100, true);

    // Holding brake at 0 speed prevents movement even on a mild downhill
    for (let i = 0; i < 40; i++) {
      engine.step(0.05, -10, 0);
    }
    expect(engine.getTelemetry().speedMs).toBe(0);
    expect(engine.getTelemetry().distanceM).toBeCloseTo(100, 3);

    // Apply P4 and accelerate for 20s
    engine.setPowerNotch(4);
    for (let i = 0; i < 400; i++) {
      engine.step(0.05, 0, 0);
    }
    const fast = engine.getTelemetry();
    expect(fast.speedKmh).toBeGreaterThan(40);
    expect(fast.distanceM).toBeGreaterThan(200);
    expect(fast.bcKpa).toBeCloseTo(0, 1);

    // Apply B7 and decelerate to full stop
    engine.setBrakeNotch(7);
    for (let i = 0; i < 600; i++) {
      engine.step(0.05, 0, 0);
    }
    const stopped = engine.getTelemetry();
    expect(stopped.speedMs).toBe(0);
    expect(stopped.accelMs2).toBe(0);
    expect(stopped.bcKpa).toBeGreaterThan(200);
  });

  it('blocks traction when doors are open and supports uphill resistance + reverse gear', () => {
    const engine = new TrainPhysicsEngine();
    engine.reset(500, false);

    // Doors open blocks power
    engine.toggleDoors();
    expect(engine.getTelemetry().doorsClosed).toBe(false);
    engine.setPowerNotch(4);
    for (let i = 0; i < 40; i++) engine.step(0.05, 0, 0);
    expect(engine.getTelemetry().speedMs).toBe(0);

    // Close doors and compare level vs uphill acceleration
    engine.toggleDoors();
    const levelEngine = new TrainPhysicsEngine();
    const uphillEngine = new TrainPhysicsEngine();
    levelEngine.reset(0, false);
    uphillEngine.reset(0, false);
    levelEngine.setPowerNotch(3);
    uphillEngine.setPowerNotch(3);
    for (let i = 0; i < 200; i++) {
      levelEngine.step(0.05, 0, 0);
      uphillEngine.step(0.05, 25, 0); // +25 permille uphill
    }
    expect(levelEngine.getTelemetry().speedKmh).toBeGreaterThan(
      uphillEngine.getTelemetry().speedKmh,
    );

    // Reverser -1 drives backward
    engine.reset(500, false);
    engine.setReverser(-1);
    engine.setPowerNotch(2);
    for (let i = 0; i < 100; i++) engine.step(0.05, 0, 0);
    expect(engine.getTelemetry().speedMs).toBeLessThan(0);
    expect(engine.getTelemetry().distanceM).toBeLessThan(500);
  });

  it('steps one-lever master controller cleanly between EB and max power', () => {
    const engine = new TrainPhysicsEngine();
    engine.reset(0, true); // Starts at B4
    expect(engine.getTelemetry().brakeNotch).toBe(4);

    // Step +1 four times to reach neutral, then +1 to reach P1
    for (let i = 0; i < 4; i++) engine.stepMasterController(1);
    expect(engine.getTelemetry().brakeNotch).toBe(0);
    expect(engine.getTelemetry().powerNotch).toBe(0);

    engine.stepMasterController(1);
    expect(engine.getTelemetry().powerNotch).toBe(1);

    // Emergency brake overrides power immediately
    engine.applyEmergencyBrake();
    expect(engine.getTelemetry().powerNotch).toBe(0);
    expect(engine.getTelemetry().isEmergencyBrake).toBe(true);
  });

  it('applies LeverDelay, negative regenerative current above RegenerationLimit, and door close timer', () => {
    const engine = new TrainPhysicsEngine();
    engine.reset(0, false);

    // Door close timer: opening is instant, closing transitions via doorsClosing -> doorsClosed
    engine.toggleDoors();
    expect(engine.getTelemetry().doorsClosed).toBe(false);
    engine.toggleDoors();
    expect(engine.getTelemetry().doorsClosing).toBe(true);
    expect(engine.getTelemetry().doorsClosed).toBe(false);
    for (let i = 0; i < 60; i++) engine.step(0.05, 0, 0); // 3.0s > default 2.5s
    expect(engine.getTelemetry().doorsClosed).toBe(true);
    expect(engine.getTelemetry().doorsClosing).toBe(false);

    // Accelerate to > 30 km/h
    engine.setPowerNotch(4);
    for (let i = 0; i < 300; i++) engine.step(0.05, 0, 0);
    expect(engine.getTelemetry().currentA).toBeGreaterThan(50);

    // Service brake at speed > regenerationLimitKmh produces negative regenerative current
    engine.setBrakeNotch(5);
    for (let i = 0; i < 12; i++) engine.step(0.05, 0, 0); // 0.6s > brakeLeverDelay
    expect(engine.getTelemetry().currentA).toBeLessThan(-30);

    // Once decelerated to stop (below regenerationLimitKmh), regenerative current cuts out to 0
    for (let i = 0; i < 600; i++) engine.step(0.05, 0, 0);
    expect(engine.getTelemetry().speedMs).toBe(0);
    expect(engine.getTelemetry().currentA).toBe(0);
  });
});
