import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsePanelText } from '../src/parsers/vehicle/index.ts';
import {
  ATS_SOUND_PLAY,
  AtsKey,
  GenericSafetyPanelMapper,
  SignalManager,
  StandardSafetyPlugin,
  TokyuCsAtcPanelMapper,
  WsSafetyPlugin,
  detectSafetyPanelMapper,
  mapGamepadToNotches,
  mapKeyboardEventToBveAction,
} from '../src/sim/index.ts';

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = 0;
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

describe('PR #18: Beacons, WsSafetyPlugin, ATS-SN Interlock, BVE5 Keymap & Panel Separation (5 items)', () => {
  afterEach(() => {
    MockWebSocket.instances = [];
    vi.unstubAllGlobals();
  });

  it('A-03: preserves negative relative sectionIndex & signed distance in SignalManager and handles ATC/ATS-P beacons', () => {
    const mgr = new SignalManager({
      signalSpeedLimits: new Map(),
      sections: [
        { distance: 0, aspects: [0, 2, 4] },
        { distance: 300, aspects: [0, 2, 4] },
        { distance: 600, aspects: [0, 2, 4] },
      ],
      beacons: [
        // Negative relative sectionIndex (-1) at 350m references section 0 (at 0m -> distance -350m)
        { distance: 350, type: 3, sectionIndex: -1, optional: 55 },
      ],
      preTrainPasses: [],
      speedLimits: [],
    });

    mgr.reset(320);
    const res = mgr.step(360, 10);
    expect(res.triggeredBeacons).toHaveLength(1);
    expect(res.triggeredBeacons[0]!.distance).toBeLessThan(0);
    expect(res.triggeredBeacons[0]!.distance).toBeCloseTo(-360, 1);

    // ATS-P beacon (type 3: stop pattern at 200m ahead, type 5: speed limit 45 km/h)
    const atsp = new StandardSafetyPlugin();
    atsp.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 5, cars: 8 });
    atsp.setMode('ATS-P');
    atsp.initialize(0);
    atsp.setBrake(0);
    const panel = new Int32Array(256);
    const sound = new Int32Array(256);
    const baseState = {
      location: 100,
      speed: 70,
      timeMs: 1000,
      bcPressure: 0,
      mrPressure: 780,
      erPressure: 490,
      bpPressure: 490,
      sapPressure: 0,
      current: 0,
    };

    atsp.elapse(baseState, panel, sound);
    atsp.setBeaconData({ type: 3, signal: 0, distance: 120, optional: 0 });
    const hAtsp = atsp.elapse({ ...baseState, location: 110, timeMs: 1100 }, panel, sound);
    expect(atsp.getHudState().patternSpeedKmh).not.toBeNull();
    expect(hAtsp.brake).toBeGreaterThanOrEqual(7);

    // ATC beacon (type 5: temporary 45 km/h limit) triggers ding & braking
    const atc = new StandardSafetyPlugin();
    atc.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 5, cars: 8 });
    atc.setMode('ATC');
    atc.initialize(0);
    atc.setBrake(0);
    atc.setBeaconData({ type: 5, signal: 18, distance: 0, optional: 45 });
    const hAtc = atc.elapse({ ...baseState, speed: 60, timeMs: 1200 }, panel, sound);
    expect(sound[2]).toBe(ATS_SOUND_PLAY);
    expect(hAtc.brake).toBeGreaterThanOrEqual(4);
    expect(atc.getHudState().speedLimitKmh).toBe(45);
  });

  it('A-04: WsSafetyPlugin holds brake on initial connect, replays full state on reconnect, and syncs HUD', () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    const fallback = new StandardSafetyPlugin();
    const wsPlugin = new WsSafetyPlugin(fallback);
    wsPlugin.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 5, cars: 8 });
    wsPlugin.initialize(4);
    wsPlugin.setBrake(4);
    wsPlugin.setSignal(16);
    wsPlugin.connect('ws://127.0.0.1:49200');

    const sock = MockWebSocket.instances[0]!;
    sock.simulateOpen();

    // Full state replay on open (load, setVehicleSpec, initialize, setSignal, setReverser, setBrake, setPower, doorClose)
    const sentTypes = sock.sent.map((m) => (JSON.parse(m) as { type: string }).type);
    expect(sentTypes).toContain('load');
    expect(sentTypes).toContain('initialize');
    expect(sentTypes).toContain('setSignal');
    expect(sentTypes).toContain('setBrake');

    // Before first elapse_result arrives, brake MUST remain at driverBrake (4), never 0!
    const panel = new Int32Array(256);
    const sound = new Int32Array(256);
    const st = {
      location: 0,
      speed: 0,
      timeMs: 1000,
      bcPressure: 200,
      mrPressure: 780,
      erPressure: 490,
      bpPressure: 490,
      sapPressure: 200,
      current: 0,
    };
    const hBeforeReply = wsPlugin.elapse(st, panel, sound);
    expect(hBeforeReply.brake).toBe(4);

    // Backpressure: calling elapse again immediately while in-flight does not flood WebSocket
    const sentCountBefore = sock.sent.length;
    wsPlugin.elapse(st, panel, sound);
    expect(sock.sent.length).toBe(sentCountBefore);

    // Bridge responds with EB intervention -> HUD reflects emergency intervention
    sock.simulateMessage({
      type: 'elapse_result',
      handles: { brake: 8, power: 0, reverser: 1, constantSpeed: 0 },
      panel: [1, 0, 1],
    });
    const hAfterReply = wsPlugin.elapse(st, panel, sound);
    expect(hAfterReply.brake).toBe(8);
    expect(wsPlugin.getHudState().intervention).toBe('emergency');
  });

  it('A-09: enforces ATS-SN reset interlock (stopped AND brake >= atsNotch)', () => {
    const plugin = new StandardSafetyPlugin();
    plugin.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 2, b67Notch: 5, cars: 8 });
    plugin.setMode('ATS-SN');
    plugin.initialize(0);
    plugin.setBrake(0);

    const panel = new Int32Array(256);
    const sound = new Int32Array(256);
    const state = {
      location: 200,
      speed: 35,
      timeMs: 1000,
      bcPressure: 0,
      mrPressure: 780,
      erPressure: 490,
      bpPressure: 490,
      sapPressure: 0,
      current: 0,
    };

    // Trigger immediate EB
    plugin.setBeaconData({ type: 1, signal: 0, distance: 0, optional: 0 });
    plugin.elapse(state, panel, sound);
    expect(plugin.getHudState().intervention).toBe('emergency');

    // Attempt reset while moving -> MUST fail
    plugin.setBrake(4);
    plugin.keyDown(AtsKey.B1);
    expect(plugin.elapse({ ...state, timeMs: 1100 }, panel, sound).brake).toBe(8);

    // Stop train, but brake < atsNotch (B1 < 2) -> MUST fail
    plugin.setBrake(1);
    plugin.elapse({ ...state, speed: 0, timeMs: 1200 }, panel, sound);
    plugin.keyDown(AtsKey.B1);
    expect(plugin.elapse({ ...state, speed: 0, timeMs: 1300 }, panel, sound).brake).toBe(8);

    // Stopped AND brake >= atsNotch (B2 >= 2) -> reset succeeds
    plugin.setBrake(2);
    plugin.keyDown(AtsKey.B1);
    plugin.setBrake(0);
    const afterReset = plugin.elapse({ ...state, speed: 0, timeMs: 1400 }, panel, sound);
    expect(afterReset.brake).toBe(0);
    expect(plugin.getHudState().intervention).toBe('none');
  });

  it('A-10: maps BVE5 keyboard layout (Space=AtsKey.S, 2..0=D..L, F1..F4) and Gamepad notches', () => {
    expect(mapKeyboardEventToBveAction({ key: ' ', code: 'Space' })).toEqual({
      kind: 'ats_key',
      key: AtsKey.S,
    });
    expect(mapKeyboardEventToBveAction({ key: '2', code: 'Digit2' })).toEqual({
      kind: 'ats_key',
      key: AtsKey.D,
    });
    expect(mapKeyboardEventToBveAction({ key: '0', code: 'Digit0' })).toEqual({
      kind: 'ats_key',
      key: AtsKey.L,
    });
    expect(mapKeyboardEventToBveAction({ key: 'F1', code: 'F1' })).toEqual({
      kind: 'toggle_timetable',
    });
    expect(mapKeyboardEventToBveAction({ key: 'F3', code: 'F3' })).toEqual({
      kind: 'toggle_const_speed',
    });
    expect(mapKeyboardEventToBveAction({ key: 'F4', code: 'F4' })).toEqual({
      kind: 'toggle_holding_brake',
    });

    // Gamepad mascon mapping
    const gpPower = mapGamepadToNotches([0, 1.0], [{ pressed: true }], {
      powerNotches: 4,
      brakeNotches: 7,
    });
    expect(gpPower.powerNotch).toBe(4);
    expect(gpPower.brakeNotch).toBe(0);
    expect(gpPower.atsConfirmPressed).toBe(true);

    const gpEb = mapGamepadToNotches([0, -1.0], [], { powerNotches: 4, brakeNotches: 7 });
    expect(gpEb.powerNotch).toBe(0);
    expect(gpEb.brakeNotch).toBe(8);
  });

  it('A-17: decouples Tokyu CS-ATC lamp indices from default GenericSafetyPanelMapper', () => {
    const genericPlugin = new StandardSafetyPlugin(); // defaults to GenericSafetyPanelMapper
    expect(genericPlugin.getPanelMapper()).toBeInstanceOf(GenericSafetyPanelMapper);
    genericPlugin.setMode('ATC');
    genericPlugin.setSignal(16); // 65 km/h

    const panel = new Int32Array(256);
    const sound = new Int32Array(256);
    genericPlugin.elapse(
      {
        location: 0,
        speed: 40,
        timeMs: 1000,
        bcPressure: 0,
        mrPressure: 780,
        erPressure: 490,
        bpPressure: 490,
        sapPressure: 0,
        current: 0,
      },
      panel,
      sound,
    );
    // Generic indices populated, Tokyu-specific indices (51, 108, 19) remain 0
    expect(panel[0]).toBe(1);
    expect(panel[6]).toBe(1);
    expect(panel[9]).toBe(65);
    expect(panel[51]).toBe(0);
    expect(panel[108]).toBe(0);

    // Panel auto-detection picks TokyuCsAtcPanelMapper when ats108/ats51 is declared
    const tokyuPanel = parsePanelText(
      `BveTs Instrument Panel 2.00\n[PilotLamp]\nSubject = ats108\nLocation = 0, 0\n[PilotLamp]\nSubject = ats51\nLocation = 10, 0\n`,
      'tokyu/panel.txt',
    );
    expect(detectSafetyPanelMapper(tokyuPanel)).toBeInstanceOf(TokyuCsAtcPanelMapper);

    const genericPanel = parsePanelText(
      `BveTs Instrument Panel 2.00\n[PilotLamp]\nSubject = ats0\nLocation = 0, 0\n`,
      'generic/panel.txt',
    );
    expect(detectSafetyPanelMapper(genericPanel)).toBeInstanceOf(GenericSafetyPanelMapper);
  });
});
