import { describe, expect, it } from 'vitest';
import {
  createDefaultPerformanceTable,
  loadVehicleFromVfs,
  parseCurrentTableCsv,
  parsePerformanceIndexText,
  parsePerformanceParamsCsv,
  parseVehicleParametersText,
  samplePerformanceParam,
} from '../src/parsers/vehicle/index.ts';
import { evaluatePanelSubject } from '../src/render/cabPanelRenderer.ts';
import { TrainPhysicsEngine } from '../src/sim/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

describe('PR #16: Pneumatic Pipes, Electro-Pneumatic Blending & Vehicle Physics (7 items)', () => {
  it('V-03: simulates ER/BP/SAP pipes, [CL] auto-air amplification, and [BcServo] rate limits', () => {
    const params = parseVehicleParametersText(`BveTs Vehicle Parameters 2.01
[Cab]
BrakeNotchCount = 7
PowerNotchCount = 4
[CL]
MaximumPressure = 350000
LeverDelay = 0
ErNormalPressure = 490000
BpNormalPressure = 490000
ErRateDown = 100000
BpRateDown = 80000
BrakeCylinderRatio = 2.5
[BcServo]
RateUp = 120000
RateDown = 100000
[AirSupplement]
RateUp = 150000
RateDown = 150000
[Compressor]
UpperPressure = 780000
LowerPressure = 640000
Rate = 25000
`);
    expect(params.brakeControlType).toBe('cl');
    expect(params.bcServo.rateUpPaPerSec).toBe(120000);
    expect(params.airSupplement.rateUpPaPerSec).toBe(150000);
    expect(params.pneumatic.compressorRatePaPerSec).toBe(25000);

    const engine = new TrainPhysicsEngine({
      parameters: params,
      performance: createDefaultPerformanceTable(),
    });
    engine.reset(0, false);
    const startTel = engine.getTelemetry();
    expect(startTel.erKpa).toBeCloseTo(490, 1);
    expect(startTel.bpKpa).toBeCloseTo(490, 1);
    expect(startTel.bcKpa).toBeCloseTo(0, 1);

    // Apply B7: ER drops first, BP follows with lag, BC rises via ratio & BcServo rate limit
    engine.setBrakeNotch(7);
    engine.step(0.05, 0, 0);
    const mid1 = engine.getTelemetry();
    expect(mid1.erKpa).toBeLessThan(490);
    expect(mid1.bpKpa).toBeGreaterThanOrEqual(mid1.erKpa);

    // Step 2.5s to settle
    for (let i = 0; i < 80; i++) engine.step(0.05, 0, 0);
    const settled = engine.getTelemetry();
    expect(settled.erKpa).toBeCloseTo(350, 1);
    expect(settled.bpKpa).toBeCloseTo(350, 1);
    expect(settled.bcKpa).toBeCloseTo(350, 1); // (490 - 350) * 2.5 = 350 kPa
    expect(evaluatePanelSubject('er', settled)).toBeCloseTo(settled.erKpa, 3);
    expect(evaluatePanelSubject('bp', settled)).toBeCloseTo(settled.bpKpa, 3);
    expect(evaluatePanelSubject('sap', settled)).toBeCloseTo(settled.sapKpa, 3);
  });

  it('V-04: parses extended PerformanceCurve (ForceMax/CurrentMax/Current0/Params.csv) and blends Brake/Force.csv', async () => {
    const vfs = MemoryVfs.fromMap('pr16-perf', {
      'veh/vehicle.txt': new TextEncoder().encode(
        `BveTs Vehicle 2.00\nParameters = params.txt\nPerformanceCurve = perf.txt\n`,
      ),
      'veh/params.txt': new TextEncoder().encode(`BveTs Vehicle Parameters 2.01
FirstCar = M
[OneLeverCab]
PowerNotchCount = 4
BrakeNotchCount = 7
[Dynamics]
MotorcarWeight = 32000
MotorcarCount = 4
TrailerWeight = 26000
TrailerCount = 0
[ECB]
MaximumPressure = 300000
LeverDelay = 0
[MainCircuit]
LeverDelay = 0
RegenerationLimit = 10
`),
      'veh/perf.txt': new TextEncoder().encode(`BveTs Vehicle Performance 2.00
[Power]
Force = power_force.csv
Current = power_current.csv
ForceMax = power_force_max.csv
CurrentMax = power_current_max.csv
Current0 = power_current0.csv
[Brake]
Force = brake_force.csv
Current = brake_current.csv
[Params]
Params = params.csv
`),
      'veh/power_force.csv': new TextEncoder().encode(
        `BveTs Vehicle Performance Table 2.00\n0, 20000, 40000, 60000, 80000\n100, 10000, 20000, 30000, 40000\n`,
      ),
      'veh/power_force_max.csv': new TextEncoder().encode(
        `BveTs Vehicle Performance Table 2.00\n0, 50000\n100, 50000\n`,
      ),
      'veh/power_current.csv': new TextEncoder().encode(
        `BveTs Vehicle Performance Table 2.00\n0, 100, 200, 300, 450\n100, 80, 160, 240, 360\n`,
      ),
      'veh/power_current_max.csv': new TextEncoder().encode(
        `BveTs Vehicle Performance Table 2.00\n0, 320\n100, 320\n`,
      ),
      'veh/power_current0.csv': new TextEncoder().encode(
        `BveTs Vehicle Performance Table 2.00\n0, 15\n100, 15\n`,
      ),
      'veh/brake_force.csv': new TextEncoder().encode(
        `BveTs Vehicle Performance Table 2.00\n0, 50000\n100, 50000\n`,
      ),
      'veh/brake_current.csv': new TextEncoder().encode(
        `BveTs Vehicle Performance Table 2.00\n0, 240\n100, 240\n`,
      ),
      'veh/params.csv': new TextEncoder().encode(
        `BveTs Vehicle Performance Table 2.00\nSpeed, ForceMax, CurrentMax\n0, 48000, 310\n100, 48000, 310\n`,
      ),
    });

    const spec = await loadVehicleFromVfs(vfs, 'veh/vehicle.txt');
    expect(spec.warnings).toEqual([]);
    expect(spec.performance.brakeForce).toHaveLength(2);
    expect(spec.performance.powerForceMax).toHaveLength(2);
    expect(spec.performance.powerCurrentMax).toHaveLength(2);
    expect(spec.performance.powerCurrent0).toHaveLength(2);
    expect(samplePerformanceParam(spec.performance.params, 'forcemax', 50)).toBeCloseTo(48000, 1);

    const engine = new TrainPhysicsEngine(spec);
    engine.reset(0, false);

    // Accelerate under P4: CurrentMax/Params caps current <= 310 A
    engine.setPowerNotch(4);
    for (let i = 0; i < 200; i++) engine.step(0.05, 0, 0);
    const fast = engine.getTelemetry();
    expect(fast.speedKmh).toBeGreaterThan(40);
    expect(fast.currentA).toBeLessThanOrEqual(310.5);

    // Apply B5 at high speed (> 10 km/h): electric brake covers demand so M-car BC stays ~0
    engine.setBrakeNotch(5);
    for (let i = 0; i < 20; i++) engine.step(0.05, 0, 0);
    const highSpeedBrake = engine.getTelemetry();
    const bdHigh = engine.getBrakeBreakdown();
    expect(bdHigh.electricBrakeN).toBeGreaterThan(50000);
    expect(highSpeedBrake.bcKpa).toBeLessThan(30);

    // Continue braking until stopped (< 10 km/h): AirSupplement takes over and BC rises
    for (let i = 0; i < 500; i++) engine.step(0.05, 0, 0);
    const stopped = engine.getTelemetry();
    const bdLow = engine.getBrakeBreakdown();
    expect(stopped.speedMs).toBe(0);
    expect(bdLow.electricBrakeN).toBe(0);
    expect(stopped.bcKpa).toBeGreaterThan(180);
  });

  it('V-10: allows simultaneous power and brake notches when brakePriority = false on [Cab]', () => {
    const params = parseVehicleParametersText(`BveTs Vehicle Parameters 2.01
[Cab]
PowerNotchCount = 4
BrakeNotchCount = 7
[MainCircuit]
BrakePriority = false
LeverDelay = 0
[ECB]
LeverDelay = 0
`);
    expect(params.isOneLeverCab).toBe(false);
    expect(params.brakePriority).toBe(false);

    const engine = new TrainPhysicsEngine({
      parameters: params,
      performance: createDefaultPerformanceTable(),
    });
    engine.reset(0, false);

    engine.setBrakeNotch(2);
    engine.setPowerNotch(4);
    const snap = engine.getTelemetry();
    expect(snap.powerNotch).toBe(4);
    expect(snap.brakeNotch).toBe(2);
    expect(snap.notchLabel).toBe('P4+B2');

    // Strong P4 overcomes light B2 and accelerates forward while BC stays applied
    for (let i = 0; i < 60; i++) engine.step(0.05, 0, 0);
    const after = engine.getTelemetry();
    expect(after.speedMs).toBeGreaterThan(0.5);
    expect(after.bcKpa).toBeGreaterThan(50);

    // Emergency brake still cuts power immediately
    engine.applyEmergencyBrake();
    expect(engine.getTelemetry().powerNotch).toBe(0);
    expect(engine.getTelemetry().isEmergencyBrake).toBe(true);
  });

  it('V-11 & V-13: enforces RegenerationLimit with Brake/Current.csv, #a/#b/#c tags, and multi-column brake current', () => {
    // V-13: #a/#b/#c section tags & cell interpolation
    const parsedTagged = parseCurrentTableCsv(`BveTs Vehicle Performance Table 2.00
#a
0, 100, 200
20, #a, 240
40, 140, 280
#b
0, 50, 100
40, 70, 140
`);
    expect(parsedTagged.rows).toHaveLength(3);
    // Interpolated mid-row (20 km/h) between 100 and 140 -> 120 (not 0!)
    expect(parsedTagged.rows[1]!.forcesN[0]).toBeCloseTo(120, 3);
    expect(parsedTagged.circuits.a).toHaveLength(3);
    expect(parsedTagged.circuits.b).toHaveLength(2);

    // Multi-column Brake/Current.csv (non-linear columns for B1..B4) + RegenerationLimit = 12 km/h
    const params = parseVehicleParametersText(`BveTs Vehicle Parameters 2.01
[OneLeverCab]
PowerNotchCount = 4
BrakeNotchCount = 4
[ECB]
LeverDelay = 0
[MainCircuit]
LeverDelay = 0
RegenerationLimit = 12
`);
    const perf = createDefaultPerformanceTable();
    perf.brakeCurrent = parseCurrentTableCsv(`BveTs Vehicle Performance Table 2.00
0, 40, 110, 210, 300
100, 40, 110, 210, 300
`).rows;

    const engine = new TrainPhysicsEngine({ parameters: params, performance: perf });
    engine.reset(0, false);
    engine.setPowerNotch(4);
    for (let i = 0; i < 200; i++) engine.step(0.05, 0, 0);
    expect(engine.getTelemetry().speedKmh).toBeGreaterThan(25);

    // B2 should sample column 2 directly (-110 A), not col1 * (2/4) = -20 A
    engine.setBrakeNotch(2);
    for (let i = 0; i < 20; i++) engine.step(0.05, 0, 0);
    expect(engine.getTelemetry().currentA).toBeLessThan(-95);
    expect(engine.getTelemetry().currentA).toBeGreaterThan(-125);

    // Keep braking until speed drops below RegenerationLimit (12 km/h) while still moving (> 2 km/h)
    let regenBelowLimitChecked = false;
    for (let i = 0; i < 400; i++) {
      const tel = engine.step(0.05, 0, 0);
      if (tel.speedKmh < 8 && tel.speedKmh > 2) {
        // After ~0.5s below 12 km/h, current decays near 0
        if (Math.abs(tel.currentA) < 5) {
          regenBelowLimitChecked = true;
          break;
        }
      }
    }
    expect(regenBelowLimitChecked).toBe(true);
  });

  it('V-17: applies FirstCar (M vs T cab BC gauge) and LoadCompensating under passenger load', () => {
    const makeSpec = (firstCar: 'M' | 'T', loadCompensating: boolean) => {
      const params = parseVehicleParametersText(`BveTs Vehicle Parameters 2.01
FirstCar = ${firstCar}
LoadCompensating = ${loadCompensating}
[OneLeverCab]
PowerNotchCount = 4
BrakeNotchCount = 7
[Dynamics]
MotorcarWeight = 32000
MotorcarCount = 2
TrailerWeight = 26000
TrailerCount = 2
[ECB]
MaximumPressure = 300000
LeverDelay = 0
[MainCircuit]
LeverDelay = 0
RegenerationLimit = 5
`);
      const perf = createDefaultPerformanceTable();
      // Partial electric brake: covers M-cars (50%) but not T-cars
      perf.brakeForce = [
        { speedKmh: 0, forcesN: [35000] },
        { speedKmh: 100, forcesN: [35000] },
      ];
      return { parameters: params, performance: perf };
    };

    // FirstCar = M vs T under partial electric brake
    const mCab = new TrainPhysicsEngine(makeSpec('M', true));
    const tCab = new TrainPhysicsEngine(makeSpec('T', true));
    for (const eng of [mCab, tCab]) {
      eng.reset(0, false);
      eng.setPowerNotch(4);
      for (let i = 0; i < 160; i++) eng.step(0.05, 0, 0);
      eng.setBrakeNotch(7);
      for (let i = 0; i < 20; i++) eng.step(0.05, 0, 0);
    }
    // Trailer cars take pneumatic share first -> T-cab BC > M-cab BC
    expect(tCab.getTelemetry().bcKpa).toBeGreaterThan(mCab.getTelemetry().bcKpa + 50);

    // LoadCompensating = true vs false with +50,000 kg passenger load
    const compOn = new TrainPhysicsEngine(makeSpec('M', true));
    const compOff = new TrainPhysicsEngine(makeSpec('M', false));
    compOn.setPassengerLoadKg(50000);
    compOff.setPassengerLoadKg(50000);
    for (const eng of [compOn, compOff]) {
      eng.reset(0, false);
      eng.setPowerNotch(4);
      for (let i = 0; i < 160; i++) eng.step(0.05, 0, 0);
      eng.setBrakeNotch(7);
      for (let i = 0; i < 40; i++) eng.step(0.05, 0, 0);
    }
    // Load-compensated train decelerates faster (lower speed after 2s of B7)
    expect(compOn.getTelemetry().speedKmh).toBeLessThan(compOff.getTelemetry().speedKmh - 1.5);
  });

  it('V-20: wires rotary inertia and Davis running/curve resistance from [Dynamics]', () => {
    const lowResParams = parseVehicleParametersText(`BveTs Vehicle Parameters 2.01
[Dynamics]
MotorcarWeight = 32000
MotorcarCount = 2
TrailerWeight = 26000
TrailerCount = 2
MotorcarInertia = 1.05
TrailerInertia = 1.02
RunningResistance = 8.0, 0.10, 0.02
CurveResistance = 0.4
[MainCircuit]
LeverDelay = 0
`);
    const highResParams = parseVehicleParametersText(`BveTs Vehicle Parameters 2.01
[Dynamics]
MotorcarWeight = 32000
MotorcarCount = 2
TrailerWeight = 26000
TrailerCount = 2
MotorcarInertia = 0.25
TrailerInertia = 0.15
RunningResistance = 24.0, 0.45, 0.09
CurveResistance = 1.2
[MainCircuit]
LeverDelay = 0
`);

    expect(highResParams.dynamics.motorcarInertia).toBeCloseTo(1.25, 4);
    expect(highResParams.dynamics.trailerInertia).toBeCloseTo(1.15, 4);

    const lowEng = new TrainPhysicsEngine({
      parameters: lowResParams,
      performance: createDefaultPerformanceTable(),
    });
    const highEng = new TrainPhysicsEngine({
      parameters: highResParams,
      performance: createDefaultPerformanceTable(),
    });
    expect(highEng.effectiveMassKg).toBeGreaterThan(lowEng.effectiveMassKg);

    lowEng.reset(0, false);
    highEng.reset(0, false);
    lowEng.setPowerNotch(4);
    highEng.setPowerNotch(4);
    for (let i = 0; i < 200; i++) {
      lowEng.step(0.05, 0, 0.002);
      highEng.step(0.05, 0, 0.002);
    }
    expect(lowEng.getTelemetry().speedKmh).toBeGreaterThan(highEng.getTelemetry().speedKmh + 5);

    // Also verify PerformanceIndex & Params.csv parsers directly
    const idx = parsePerformanceIndexText(`BveTs Vehicle Performance 2.00
[Power]
Force = p_f.csv
ForceMax = p_fmax.csv
CurrentMax = p_cmax.csv
Current0 = p_c0.csv
[Brake]
Force = b_f.csv
Current = b_c.csv
[Params]
Params = params.csv
`);
    expect(idx.powerForceMaxPath).toBe('p_fmax.csv');
    expect(idx.powerCurrentMaxPath).toBe('p_cmax.csv');
    expect(idx.powerCurrent0Path).toBe('p_c0.csv');
    expect(idx.paramsPath).toBe('params.csv');

    const scalarParams = parsePerformanceParamsCsv(`ForceMax = 45000\nCurrentMax, 280\n`);
    expect(samplePerformanceParam(scalarParams, 'forcemax', 10)).toBe(45000);
    expect(samplePerformanceParam(scalarParams, 'currentmax', 10)).toBe(280);
  });
});
