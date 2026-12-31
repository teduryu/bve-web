import { describe, expect, it } from 'vitest';
import {
  parsePanelText,
  parseVehicleParametersText,
} from '../src/parsers/vehicle/index.ts';
import {
  computePanelLayout,
  evaluatePanelSubject,
  quantizeGaugeValue,
  resolveDigitalNumberFrame,
  stepNeedleSpring,
} from '../src/render/index.ts';
import type { TrainTelemetrySnapshot } from '../src/sim/index.ts';

function makeTelemetry(overrides: Partial<TrainTelemetrySnapshot> = {}): TrainTelemetrySnapshot {
  return {
    distanceM: 0,
    speedMs: 25,
    speedKmh: 94.6,
    accelMs2: 0,
    reverser: 1,
    powerNotch: 2,
    brakeNotch: 0,
    effectiveBrakeNotch: 0,
    isEmergencyBrake: false,
    doorsClosed: true,
    doorsClosing: false,
    bcKpa: 185,
    mrKpa: 762,
    erKpa: 490,
    bpKpa: 490,
    sapKpa: 185,
    currentA: 240,
    notchLabel: 'P2',
    reverserLabel: '前',
    ...overrides,
  };
}

describe('PR #13: Cab Panel Nighttime, Vanishing Point & Spec Fidelity (14 items)', () => {
  it('V-02: computePanelLayout aligns [This] Center/Origin/Perspective to 3D vanishing point', () => {
    const panel = parsePanelText(
      `BveTs Instrument Panel 2.01
[This]
Resolution = 900
Left = -120
Top = 40
Right = 1204
Bottom = 984
Center = 630, 500
Origin = 630, 408
Perspective = 1.0
DaytimeImage = this.png
NighttimeImage = thisN.png
`,
      'veh/panel.txt',
    );

    expect(panel.base.nighttimeImage).toBe('veh/thisN.png');
    const layout = computePanelLayout(panel.base, 1280, 720);
    // Origin Y (408) is above Center Y (500), so vanishingScreenY must be above viewport vertical center (360)
    expect(layout.vanishingScreenY).toBeLessThan(360);
    // Three.js setViewOffset Y = h/2 - vanishingScreenY > 0 shifts horizon upward to match windshield
    expect(layout.cameraViewOffsetY).toBeGreaterThan(0);
    expect(layout.cameraFovDeg).toBeCloseTo(50, 5);
  });

  it('V-05: resolveDigitalNumberFrame handles negative reverser and out-of-range blanks without clamping -1 to 0', () => {
    expect(resolveDigitalNumberFrame('reverser', -1, 3)).toBe(0);
    expect(resolveDigitalNumberFrame('reverser', 0, 3)).toBe(1);
    expect(resolveDigitalNumberFrame('reverser', 1, 3)).toBe(2);
    // Generic negative value should be blank (null) instead of falsely clamping to 0
    expect(resolveDigitalNumberFrame('ats5', -1, 10)).toBeNull();
    expect(resolveDigitalNumberFrame('ats5', 4, 10)).toBe(4);
    expect(resolveDigitalNumberFrame('ats5', 12, 10)).toBeNull();
  });

  it('V-06: stepNeedleSpring preserves high NaturalFreq (271 rad/s) and enforces StopPin/Backstop', () => {
    // High NaturalFreq (e.g. tokyu9000 bc/mr needle = 271 rad/s) converges much faster than old 28 rad/s cap
    const fast = stepNeedleSpring({ angleRad: 0, angularVel: 0 }, 1.0, 271, 0.7, 0.016);
    const slow = stepNeedleSpring({ angleRad: 0, angularVel: 0 }, 1.0, 28, 0.7, 0.016);
    expect(Math.abs(fast.angleRad - 1.0)).toBeLessThan(Math.abs(slow.angleRad - 1.0));
    expect(Number.isFinite(fast.angleRad)).toBe(true);

    // StopPin prevents overshooting beyond lastAngleRad
    const clamped = stepNeedleSpring(
      { angleRad: 0, angularVel: 0 },
      1.0,
      40,
      0.2,
      0.04,
      { initialAngleRad: 0, lastAngleRad: 1.0, stopPin: true },
    );
    expect(clamped.angleRad).toBeLessThanOrEqual(1.0);
    expect(clamped.angleRad).toBeGreaterThanOrEqual(0);
  });

  it('V-07: evaluatePanelSubject supports clock (hour/min/sec/ms), constspeed, holdingbrake, and split digits', () => {
    const t = makeTelemetry({ speedKmh: 108.4, bcKpa: 235, mrKpa: 789 });
    // 08:34:56.789
    const simTimeSec = 8 * 3600 + 34 * 60 + 56.789;
    const ctx = { simTimeSec, constSpeed: true, holdingBrake: true };

    expect(evaluatePanelSubject('hour', t, ctx)).toBe(8);
    expect(evaluatePanelSubject('hour10', t, ctx)).toBe(0);
    expect(evaluatePanelSubject('hour1', t, ctx)).toBe(8);
    expect(evaluatePanelSubject('min', t, ctx)).toBe(34);
    expect(evaluatePanelSubject('min10', t, ctx)).toBe(3);
    expect(evaluatePanelSubject('min1', t, ctx)).toBe(4);
    expect(evaluatePanelSubject('sec', t, ctx)).toBe(56);
    expect(evaluatePanelSubject('sec10', t, ctx)).toBe(5);
    expect(evaluatePanelSubject('sec1', t, ctx)).toBe(6);
    expect(evaluatePanelSubject('ms', t, ctx)).toBe(789);
    expect(evaluatePanelSubject('constspeed', t, ctx)).toBe(1);
    expect(evaluatePanelSubject('holdingbrake', t, ctx)).toBe(1);

    expect(evaluatePanelSubject('kmph100', t, ctx)).toBe(1);
    expect(evaluatePanelSubject('kmph10', t, ctx)).toBe(0);
    expect(evaluatePanelSubject('kmph1', t, ctx)).toBe(8);
    expect(evaluatePanelSubject('bc100', t, ctx)).toBe(2);
    expect(evaluatePanelSubject('bc10', t, ctx)).toBe(3);
    expect(evaluatePanelSubject('bc1', t, ctx)).toBe(5);
  });

  it('V-08 / V-15 / V-16 / V-21: parses [Timetable], [Needle] StopPin/Backstop/Tilt, negative layers, # comments, and headerless panels', () => {
    const panel = parsePanelText(
      `[This]
TransparentColor = #0000FF # blue key
[PilotLamp]
Subject = true
Location = 10, 20 # behind base
Layer = -2
DaytimeImage = bg.png
NighttimeImage = bgN.png
[Needle]
Subject = bc
Location = 100, 200
NaturalFreq = 271 # fast gauge
StopPin = true
Backstop = true
Tilt = 15
Layer = 2
[Timetable]
Location = 700, 300
Width = 160
Height = 220
Layer = 3
`,
      'veh/panel.txt',
    );

    expect(panel.base.transparentColor).toBe('#0000FF');
    expect(panel.elements).toHaveLength(3);
    // Sorted by layer: negative layer first
    expect(panel.elements[0]?.layer).toBe(-2);
    expect(panel.elements[1]?.kind).toBe('needle');
    if (panel.elements[1]?.kind === 'needle') {
      expect(panel.elements[1].naturalFreq).toBe(271);
      expect(panel.elements[1].stopPin).toBe(true);
      expect(panel.elements[1].backstop).toBe(true);
      expect(panel.elements[1].tiltDeg).toBe(15);
    }
    expect(panel.elements[2]?.kind).toBe('timetable');
    if (panel.elements[2]?.kind === 'timetable') {
      expect(panel.elements[2].x).toBe(700);
      expect(panel.elements[2].width).toBe(160);
      expect(panel.elements[2].height).toBe(220);
    }
  });

  it('V-14: quantizeGaugeValue discretizes DigitalGauge by Step', () => {
    expect(quantizeGaugeValue(53.7, 0, 120, 5)).toBe(50);
    expect(quantizeGaugeValue(55.0, 0, 120, 5)).toBe(55);
    expect(quantizeGaugeValue(130, 0, 120, 5)).toBe(120);
  });

  it('V-19 / V-21 / R-14 / R-20: distinguishes [OneLeverCab] vs [Cab] and preserves ViewPoint x/y/z in headerless files', () => {
    const oneLever = parseVehicleParametersText(`[OneLeverCab]
PowerNotchCount = 4
BrakeNotchCount = 7
[ViewPoint]
X = -0.65
Y = 2.55
Z = -1.25
`);
    expect(oneLever.isOneLeverCab).toBe(true);
    expect(oneLever.viewPoint).toEqual({ x: -0.65, y: 2.55, z: -1.25 });

    const twoHandle = parseVehicleParametersText(`BveTs Vehicle Parameters 2.01
[Cab]
PowerNotchCount = 5
`);
    expect(twoHandle.isOneLeverCab).toBe(false);
    expect(twoHandle.powerNotchCount).toBe(5);
  });
});
