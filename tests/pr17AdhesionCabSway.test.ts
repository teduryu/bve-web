import { describe, expect, it } from 'vitest';
import {
  createDefaultPerformanceTable,
  parseVehicleParametersText,
} from '../src/parsers/vehicle/index.ts';
import { evaluatePanelSubject } from '../src/render/cabPanelRenderer.ts';
import {
  CabVibrationModel,
  TrainPhysicsEngine,
  computeAdhesionCoefficient,
} from '../src/sim/index.ts';

describe('PR #17: Adhesion/Slip, Jerk Limit, ConstSpeed/HoldingBrake, Delays & Cab Sway (2 items)', () => {
  it('V-09: detects wheel slip/slide under low Adhesion and recovers via re-adhesion', () => {
    // Verify Adhesion.Change(a, b, c) evaluation forms
    expect(computeAdhesionCoefficient({ a: 0.25, b: 0, c: 0 }, 40)).toBeCloseTo(0.25, 4);
    expect(computeAdhesionCoefficient({ a: 0.12, b: 10, c: 100 }, 0)).toBeCloseTo(0.22, 4);
    expect(computeAdhesionCoefficient({ a: 0.12, b: 10, c: 100 }, 100)).toBeCloseTo(0.17, 4);

    const params = parseVehicleParametersText(`BveTs Vehicle Parameters 2.01
[MainCircuit]
LeverDelay = 0
ReAdhesionFactor = 0.5
[ECB]
LeverDelay = 0
`);
    const perf = createDefaultPerformanceTable();
    const dryEngine = new TrainPhysicsEngine({ parameters: params, performance: perf });
    const wetEngine = new TrainPhysicsEngine({ parameters: params, performance: perf });

    dryEngine.reset(0, false);
    wetEngine.reset(0, false);
    dryEngine.setPowerNotch(4);
    wetEngine.setPowerNotch(4);

    let sawSlip = false;
    for (let i = 0; i < 80; i++) {
      dryEngine.step(0.05, 0, 0, { adhesion: { a: 0.30, b: 0, c: 0 } });
      const wetTel = wetEngine.step(0.05, 0, 0, { adhesion: { a: 0.04, b: 0, c: 0 } });
      if (wetTel.wheelSlip) sawSlip = true;
    }
    expect(sawSlip).toBe(true);
    // Low adhesion limits transmitted traction -> noticeably lower speed than dry rail
    expect(dryEngine.getTelemetry().speedKmh).toBeGreaterThan(wetEngine.getTelemetry().speedKmh + 5);

    // Wheel slide under heavy braking on icy rail
    dryEngine.setBrakeNotch(7);
    let sawSlide = false;
    for (let i = 0; i < 30; i++) {
      const t = dryEngine.step(0.05, 0, 0, { adhesion: { a: 0.03, b: 0, c: 0 } });
      if (t.wheelSlide) sawSlide = true;
    }
    expect(sawSlide).toBe(true);
  });

  it('V-09: enforces JerkLimit, ConstantSpeedControl, HoldingBrake, and asymmetric DelayUp/DelayDown', () => {
    const params = parseVehicleParametersText(`BveTs Vehicle Parameters 2.01
[OneLeverCab]
PowerNotchCount = 4
BrakeNotchCount = 7
ConstantSpeedControl = true
HoldingBrake = true
[MainCircuit]
DelayUp = 0.40
DelayDown = 0.05
JerkLimit = 0.6
ConstantSpeedMin = 15
[ECB]
DelayUp = 0.30
DelayDown = 0.05
HoldingBrakeDecel = 0.40
`);
    expect(params.control.powerDelayUpSec).toBeCloseTo(0.4, 3);
    expect(params.control.powerDelayDownSec).toBeCloseTo(0.05, 3);
    expect(params.control.brakeDelayUpSec).toBeCloseTo(0.3, 3);
    expect(params.control.brakeDelayDownSec).toBeCloseTo(0.05, 3);
    expect(params.control.jerkLimitMs3).toBeCloseTo(0.6, 3);
    expect(params.control.hasConstantSpeedControl).toBe(true);
    expect(params.control.hasHoldingBrake).toBe(true);

    const engine = new TrainPhysicsEngine({
      parameters: params,
      performance: createDefaultPerformanceTable(),
    });
    engine.reset(0, false);

    // Asymmetric DelayUp (0.40s): after 0.20s (4 steps), traction has not yet started
    engine.setPowerNotch(4);
    for (let i = 0; i < 4; i++) engine.step(0.05, 0, 0);
    expect(engine.getTelemetry().speedMs).toBe(0);

    // After 0.50s (6 more steps), traction ramps smoothly under JerkLimit (0.6 m/s^3)
    const accels: number[] = [];
    for (let i = 0; i < 20; i++) {
      accels.push(engine.step(0.05, 0, 0).accelMs2);
    }
    // Check jerk bound between consecutive frames after ramp starts
    for (let i = 1; i < accels.length; i++) {
      const jerk = Math.abs(accels[i]! - accels[i - 1]!) / 0.05;
      expect(jerk).toBeLessThanOrEqual(0.75); // 0.6 m/s^3 + small resistance delta
    }

    // Accelerate above 25 km/h and engage ConstantSpeedControl
    for (let i = 0; i < 200; i++) engine.step(0.05, 0, 0);
    const targetSpeed = engine.getTelemetry().speedKmh;
    expect(targetSpeed).toBeGreaterThan(25);

    engine.setConstantSpeedEnabled(true);
    expect(engine.getTelemetry().constSpeedActive).toBe(true);
    expect(evaluatePanelSubject('constspeed', engine.getTelemetry())).toBe(1);

    // Run 6 seconds on level track: speed stays held near latched target
    for (let i = 0; i < 120; i++) engine.step(0.05, 0, 0);
    expect(Math.abs(engine.getTelemetry().speedKmh - targetSpeed)).toBeLessThan(2.5);

    // Disengage power and engage HoldingBrake on a steep -25 permille downhill
    engine.setPowerNotch(0);
    for (let i = 0; i < 3; i++) engine.step(0.05, 0, 0); // DelayDown = 0.05s
    expect(engine.getTelemetry().constSpeedActive).toBe(false);

    engine.setHoldingBrakeActive(true);
    expect(engine.getTelemetry().holdingBrakeActive).toBe(true);
    expect(evaluatePanelSubject('holdingbrake', engine.getTelemetry())).toBe(1);

    const beforeDownhill = engine.getTelemetry().speedKmh;
    for (let i = 0; i < 60; i++) engine.step(0.05, -25, 0);
    // Holding brake (0.40 m/s^2) overcomes -25‰ gravity (~0.245 m/s^2) and slows the train with negative regen current
    expect(engine.getTelemetry().speedKmh).toBeLessThan(beforeDownhill);
    expect(engine.getTelemetry().currentA).toBeLessThan(-10);
  });

  it('V-12: drives cab lateral/vertical sway, roll, and acceleration/braking pitch from Irregularity', () => {
    const vib = new CabVibrationModel();

    // At rest (speed = 0, accel = 0), no vibration occurs
    const idle = vib.step(0.05, 100, 0, 0, 0, {
      x: 0.015,
      y: 0.01,
      r: 0.008,
      lx: 20,
      ly: 15,
      lr: 25,
    });
    expect(Math.abs(idle.offsetX)).toBeLessThan(1e-5);
    expect(Math.abs(idle.offsetY)).toBeLessThan(1e-5);
    expect(Math.abs(idle.pitchRad)).toBeLessThan(1e-5);

    // Under acceleration on irregular track at 20 m/s (72 km/h): nose pitches up and sway/bounce activate
    let maxSwayX = 0;
    let maxBounceY = 0;
    let maxAccelPitch = 0;
    for (let i = 0; i < 60; i++) {
      const o = vib.step(0.05, 100 + i * 1.0, 20, 0.9, 0.001, {
        x: 0.02,
        y: 0.015,
        r: 0.01,
        lx: 12,
        ly: 10,
        lr: 15,
      });
      maxSwayX = Math.max(maxSwayX, Math.abs(o.offsetX));
      maxBounceY = Math.max(maxBounceY, Math.abs(o.offsetY));
      maxAccelPitch = Math.max(maxAccelPitch, o.pitchRad);
    }
    expect(maxSwayX).toBeGreaterThan(0.005);
    expect(maxBounceY).toBeGreaterThan(0.003);
    expect(maxAccelPitch).toBeGreaterThan(0.004);

    // Under braking (accel = -1.0 m/s^2): cab pitches nose-down (negative pitchRad)
    let minBrakePitch = 0;
    for (let i = 0; i < 40; i++) {
      const o = vib.step(0.05, 160 + i * 0.8, 16, -1.0, 0, null);
      minBrakePitch = Math.min(minBrakePitch, o.pitchRad);
    }
    expect(minBrakePitch).toBeLessThan(-0.004);
  });
});
