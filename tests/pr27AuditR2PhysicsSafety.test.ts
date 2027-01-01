import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultPerformanceTable,
  createDefaultVehicleParameters,
  loadVehicleFromVfs,
  parsePanelText,
  parseVehicleParametersText,
  sampleForceCurve,
} from '../src/parsers/vehicle/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';
import {
  ATS_CONSTANTSPEED_CONTINUE,
  AtsKey,
  CabVibrationModel,
  SignalManager,
  StandardSafetyPlugin,
  TrainPhysicsEngine,
  WsSafetyPlugin,
} from '../src/sim/index.ts';

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  bufferedAmount = 100_000; // Above 65536 threshold
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  simulateOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
  simulateMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

describe('PR #27: Round-2 Audit Phase 3A (Vehicle Parsers, Physics & Safety)', () => {
  afterEach(() => {
    MockWebSocket.instances = [];
    vi.unstubAllGlobals();
  });

  it('R2-M17: sampleForceCurve supports clamp extrapolation without tapering to 0', () => {
    const rows = [
      { speedKmh: 0, forcesN: [500] },
      { speedKmh: 100, forcesN: [400] },
    ];
    expect(sampleForceCurve(rows, 140, 1, 'taper')).toBe(0);
    expect(sampleForceCurve(rows, 140, 1, 'clamp')).toBe(400);
  });

  it('R2-M18 & R2-L14: regenerates default notch labels when notch counts change & parses BrakePriority=0 as false', () => {
    const text = `BveTs Vehicle Parameters 2.01
[Cab]
PowerNotchCount = 5
BrakeNotchCount = 8
[MainCircuit]
BrakePriority = 0
`;
    const p = parseVehicleParametersText(text);
    expect(p.powerLabels).toEqual(['切', 'P1', 'P2', 'P3', 'P4', 'P5']);
    expect(p.brakeLabels).toEqual(['切', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'EB']);
    expect(p.brakePriority).toBe(false);
  });

  it('R2-L15 & R2-L17: warns on missing brakeForcePath & clamps panel [This] Resolution >= 1', async () => {
    const vfs = MemoryVfs.fromMap('pr27', {
      'train/vehicle.txt': 'BveTs Vehicle 2.00\nPerformanceCurve = perf.txt\n',
      'train/perf.txt': 'BveTs Vehicle Performance 1.00\n[Brake]\nForce = missing_brake.csv\n',
    });
    const pkg = await loadVehicleFromVfs(vfs, 'train/vehicle.txt');
    expect(pkg.warnings.some((w) => w.includes('missing_brake.csv'))).toBe(true);

    const panel = parsePanelText('BveTs Instrument Panel 2.00\n[This]\nResolution = 0\n', 'train/panel.txt');
    expect(panel.base.resolution).toBeGreaterThanOrEqual(1);
  });

  it('R2-M16: TrainPhysicsEngine and CabVibrationModel stay finite under NaN/Infinity inputs', () => {
    const phys = new TrainPhysicsEngine({
      parameters: createDefaultVehicleParameters(),
      performance: createDefaultPerformanceTable(),
    });
    phys.reset(100, false);
    phys.setPowerNotch(2);
    const t0 = phys.step(Number.NaN, 0, 0);
    expect(Number.isFinite(t0.distanceM)).toBe(true);
    const t1 = phys.step(0.05, Number.NaN, Number.POSITIVE_INFINITY);
    expect(Number.isFinite(t1.speedMs)).toBe(true);
    expect(Number.isFinite(t1.accelMs2)).toBe(true);

    const vib = new CabVibrationModel();
    const o0 = vib.step(Number.NaN, 0, 10, 0, 0, null);
    expect(Number.isFinite(o0.offsetX)).toBe(true);
    const o1 = vib.step(0.05, Number.NaN, Number.POSITIVE_INFINITY, Number.NaN, Number.NaN, {
      x: Number.NaN,
      y: Number.POSITIVE_INFINITY,
      r: Number.NaN,
      lx: Number.NaN,
      ly: 0,
      lr: -5,
    });
    expect(Number.isFinite(o1.offsetX)).toBe(true);
    expect(Number.isFinite(o1.offsetY)).toBe(true);
    expect(Number.isFinite(o1.pitchRad)).toBe(true);
    expect(Number.isFinite(o1.rollRad)).toBe(true);
  });

  it('R2-M19, R2-L16, R2-L18 & R2-L19: holdingBrake gate, brakeCurrentCircuits/currentmax, compressorRunning, reset(), plugin override, jerk breakdown', () => {
    const params = createDefaultVehicleParameters();
    params.control.hasHoldingBrake = true;
    params.control.powerDelayUpSec = 0;
    params.control.brakeDelayUpSec = 0;
    params.control.brakeDelayDownSec = 0;
    params.control.jerkLimitMs3 = 0.5;
    const perf = createDefaultPerformanceTable();
    perf.brakeCurrent = [{ speedKmh: 0, forcesN: [300] }, { speedKmh: 100, forcesN: [300] }];
    perf.brakeCurrentCircuits = {
      a: [{ speedKmh: 0, forcesN: [200] }, { speedKmh: 100, forcesN: [200] }],
      b: [{ speedKmh: 0, forcesN: [100] }, { speedKmh: 100, forcesN: [100] }],
    };
    perf.brakeParams = { scalars: { currentmax: 120 }, rows: [] };

    const phys = new TrainPhysicsEngine({ parameters: params, performance: perf });
    phys.reset(0, false);
    phys.setPowerNotch(4);
    for (let i = 0; i < 60; i++) phys.step(0.05, 0, 0);
    phys.setPowerNotch(0);

    // Holding brake gated on reverser !== 0 && doorsClosed
    phys.toggleHoldingBrake();
    phys.setDoorsOpen(true);
    phys.step(0.05, 0, 0);
    expect(phys.getBrakeBreakdown().electricBrakeN).toBe(0);
    phys.setDoorsOpen(false);
    for (let i = 0; i < 60; i++) phys.step(0.05, 0, 0);

    // Regenerative current uses brakeCurrentCircuits avg (150A) capped by brakeParams.currentmax (120A)
    phys.setBrakeNotch(4);
    for (let i = 0; i < 20; i++) phys.step(0.05, 0, 0);
    const tBrk = phys.getTelemetry();
    expect(tBrk.currentA).toBeLessThan(0);
    expect(Math.abs(tBrk.currentA)).toBeLessThanOrEqual(121);
    expect(typeof tBrk.compressorRunning).toBe('boolean');

    // R2-L18: setBrakeNotch(0) while plugin override is active must not transiently drop effectiveBrakeNotch
    phys.step(0.05, 0, 0, { brakeNotch: 6 });
    phys.setBrakeNotch(0);
    expect(phys.getTelemetry().effectiveBrakeNotch).toBe(6);

    // R2-L19: Jerk limiting scales lastBreakdown proportionally
    phys.reset(0, false);
    phys.setPowerNotch(4);
    for (let i = 0; i < 80; i++) phys.step(0.05, 0, 0);
    phys.setPowerNotch(0);
    phys.setBrakeNotch(7);
    phys.step(0.02, 0, 0);
    const bd = phys.getBrakeBreakdown();
    expect(bd.electricBrakeN + bd.pneumaticBrakeN).toBeLessThan(bd.requestedTotalN);
  });

  it('R2-M26, R2-M27, R2-M28 & R2-L29: StandardSafetyPlugin Type 3 locationM, ATS-P overrun EB, ATS-SN no timer reset, initialize() reset', () => {
    const plugin = new StandardSafetyPlugin();
    plugin.setMode('ATS-P');
    const spec = { brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 5, cars: 4 };
    plugin.load(spec);
    plugin.initialize(0);

    // R2-M26: setExternalContext updates locationM before beacon dispatch
    plugin.setExternalContext({
      routeSpeedLimitKmh: null,
      distanceToStopSignalM: null,
      stationInRange: false,
      locationM: 500,
    });
    plugin.setBeaconData({ type: 3, signal: 0, distance: 100, optional: 0 });
    const panel = new Int32Array(256);
    const sound = new Int32Array(256);
    // At location 550m -> 50m remaining (stop target 600m), pattern speed ~ sqrt(2*0.72*35)*3.6 ~ 25.5 km/h
    const hPattern = plugin.elapse(
      { location: 550, speed: 60, timeMs: 1000, bcPressure: 0, mrPressure: 780, erPressure: 490, bpPressure: 490, sapPressure: 0, current: 0 },
      panel,
      sound,
    );
    expect(hPattern.brake).toBe(7);

    // R2-M27: ATS-P stop-distance overrun (<= 0m while moving > 0.5 km/h) escalates to EB (notch 8)
    const hOverrun = plugin.elapse(
      { location: 605, speed: 20, timeMs: 2000, bcPressure: 0, mrPressure: 780, erPressure: 490, bpPressure: 490, sapPressure: 0, current: 0 },
      panel,
      sound,
    );
    expect(hOverrun.brake).toBe(8);
    expect(plugin.getHudState().intervention).toBe('emergency');

    // R2-L29: initialize() resets stale routeSpeedLimitKmh / doorsOpen / lastEffectiveLimitKmh
    plugin.setExternalContext({ routeSpeedLimitKmh: 45, distanceToStopSignalM: 50, stationInRange: true });
    plugin.doorOpen();
    plugin.initialize(0);
    expect(plugin.getHudState().speedLimitKmh).toBeNull();

    // R2-M28: Second ATS-SN Type 0 red beacon does not reset active 5s alarm timer
    const sn = new StandardSafetyPlugin();
    sn.setMode('ATS-SN');
    sn.load(spec);
    sn.initialize(0);
    sn.setBeaconData({ type: 0, signal: 0, distance: 200, optional: 0 });
    for (let t = 0; t <= 4000; t += 100) {
      sn.elapse(
        { location: t * 0.01, speed: 40, timeMs: t, bcPressure: 0, mrPressure: 780, erPressure: 490, bpPressure: 490, sapPressure: 0, current: 0 },
        panel,
        sound,
      );
    }
    // Second Type 0 red beacon arrives at t=4000ms
    sn.setBeaconData({ type: 0, signal: 0, distance: 100, optional: 0 });
    let ebTriggered = false;
    for (let t = 4100; t <= 5300; t += 100) {
      const h = sn.elapse(
        { location: t * 0.01, speed: 40, timeMs: t, bcPressure: 0, mrPressure: 780, erPressure: 490, bpPressure: 490, sapPressure: 0, current: 0 },
        panel,
        sound,
      );
      if (h.brake === 8) ebTriggered = true;
    }
    expect(ebTriggered).toBe(true);
  });

  it('R2-L27, R2-L28 & R2-L31: SignalManager reverse beacon order, out-of-range positive section aspect, empty aspects fallback', () => {
    const mgr = new SignalManager({
      signalSpeedLimits: new Map(),
      sections: [
        { distance: 0, aspects: [10, 18] },
        { distance: 200, aspects: [] },
      ],
      beacons: [
        { distance: 50, type: 3, sectionIndex: 5, optional: 100 },
        { distance: 100, type: 3, sectionIndex: 5, optional: 200 },
      ],
      preTrainPasses: [],
      speedLimits: [],
    });
    // R2-L31: Empty section aspects on ATC route returns 18
    expect(mgr.computeSectionAspect(1, null)).toBe(18);

    // Move forward from 0 to 150 -> triggers beacons at 50 (optional 100) then 100 (optional 200)
    mgr.reset(0);
    const fwd = mgr.step(150, 1);
    expect(fwd.triggeredBeacons.map((b) => b.optional)).toEqual([100, 200]);
    // R2-L28: Out-of-range positive sectionIndex (+5) resolves to clear ATC aspect (18)
    expect(fwd.triggeredBeacons[0]!.signal).toBe(18);

    // R2-L27: Move backward from 150 to 0 -> triggers beacons in reverse travel order (200 then 100)
    const rev = mgr.step(0, 2);
    expect(rev.triggeredBeacons.map((b) => b.optional)).toEqual([200, 100]);
  });

  it('R2-M29, R2-M30, R2-M31 & R2-L30: WsSafetyPlugin discrete events bypass bufferedAmount, finite handle check, fallback sync, no duplicate disconnect', () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    const fallback = new StandardSafetyPlugin();
    fallback.setMode('ATS-SN');
    const statuses: string[] = [];
    const wsPlugin = new WsSafetyPlugin(fallback, (s) => statuses.push(s));

    // R2-L30: Calling disconnect when already disconnected does not emit duplicate status
    wsPlugin.disconnect();
    expect(statuses).toEqual([]);

    wsPlugin.connect('ws://127.0.0.1:49200');
    const sock = MockWebSocket.instances[0]!;
    sock.simulateOpen();

    // R2-M29: High bufferedAmount drops elapse, but MUST NOT drop discrete safety events
    const panel = new Int32Array(256);
    const sound = new Int32Array(256);
    wsPlugin.elapse(
      { location: 100, speed: 50, timeMs: 1000, bcPressure: 0, mrPressure: 780, erPressure: 490, bpPressure: 490, sapPressure: 0, current: 0 },
      panel,
      sound,
    );
    wsPlugin.setBeaconData({ type: 0, signal: 0, distance: 100, optional: 0 });
    wsPlugin.keyDown(AtsKey.S);
    expect(sock.sent.some((s) => s.includes('"type":"elapse"'))).toBe(false);
    expect(sock.sent.some((s) => s.includes('"type":"setBeaconData"'))).toBe(true);
    expect(sock.sent.some((s) => s.includes('"type":"keyDown"'))).toBe(true);

    // R2-M31: Non-finite handles in WS response are ignored; valid handles with missing constantSpeed default safely
    sock.simulateMessage({ type: 'elapse_result', handles: { brake: 3, power: 0, reverser: 1 } });
    const hValid = wsPlugin.elapse(
      { location: 110, speed: 45, timeMs: 1100, bcPressure: 0, mrPressure: 780, erPressure: 490, bpPressure: 490, sapPressure: 0, current: 0 },
      panel,
      sound,
    );
    expect(hValid).toEqual({ brake: 3, power: 0, reverser: 1, constantSpeed: ATS_CONSTANTSPEED_CONTINUE });

    sock.simulateMessage({ type: 'elapse_result', handles: { brake: Number.NaN, power: 'bad', reverser: 1 } });
    const hAfterBad = wsPlugin.elapse(
      { location: 120, speed: 40, timeMs: 1200, bcPressure: 0, mrPressure: 780, erPressure: 490, bpPressure: 490, sapPressure: 0, current: 0 },
      panel,
      sound,
    );
    expect(hAfterBad.brake).toBe(3);

    // R2-M30: Fallback elapse was kept synchronized while connected
    const spy = vi.spyOn(fallback, 'elapse');
    wsPlugin.elapse(
      { location: 130, speed: 35, timeMs: 1300, bcPressure: 0, mrPressure: 780, erPressure: 490, bpPressure: 490, sapPressure: 0, current: 0 },
      panel,
      sound,
    );
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
