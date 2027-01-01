import { describe, expect, it } from 'vitest';
import type { AiTrainDefinition, StationStop } from '../src/parsers/map/index.ts';
import { AiTrainManager, StationController } from '../src/sim/index.ts';
import { worldOffsetToTrackLocalX } from '../src/render/routeTransform.ts';

function makeStop(overrides: Partial<StationStop> = {}): StationStop {
  return {
    stationKey: 'st1',
    name: 'Test Station',
    distance: 100,
    arrivalTimeSec: 12 * 3600,
    departureTimeSec: 12 * 3600 + 20,
    defaultTimeSec: 12 * 3600 - 10,
    stoppageTimeSec: 5,
    alightingTimeSec: 0,
    passengers: 0,
    marginMin: -10,
    marginMax: 15,
    doorSide: -1,
    isPass: false,
    signalFlag: 1,
    doorReopenProb: 0,
    stuckInDoorProb: 0,
    arrivalSoundKey: null,
    departureSoundKey: 'dep_melody',
    ...overrides,
  };
}

function makeAiTrain(overrides: Partial<AiTrainDefinition> = {}): AiTrainDefinition {
  return {
    key: 'ai1',
    filePath: 'ai1.txt',
    trackKey: 'track1',
    direction: 1,
    enableTimeSec: 0,
    cars: [{ structureKey: 'car', distance: 0, z: 0, span: 20 }],
    stops: [],
    sounds3D: [],
    ...overrides,
  };
}

describe('PR #28: Round-2 Audit Phase 3B (Station Controller & AI Train Manager)', () => {
  it('R2-M33 & R2-L33: door incident applies real countdown even after early arrival, evaluates probs independently, and replays departure melody after reopen', () => {
    // Early arrival: defaultTime is 12:00:00, departureTime is 12:00:20, stoppageTime is 5s.
    // After waiting 20s for departureTime, dwellElapsedSec (20) >> stoppageTime (5),
    // yet door_reopen MUST still enforce a real 5s countdown and replay departureSoundKey!
    const rngCalls = [0.05, 0.05]; // Both stuck (prob 0.5) and reopen (prob 0.5) trigger independently -> 4 + 5 = 9s
    let idx = 0;
    const ctrl = new StationController(
      [
        makeStop({
          defaultTimeSec: 12 * 3600,
          arrivalTimeSec: 12 * 3600,
          departureTimeSec: 12 * 3600 + 20,
          stoppageTimeSec: 5,
          stuckInDoorProb: 0.5,
          doorReopenProb: 0.5,
          departureSoundKey: 'dep_melody',
        }),
      ],
      { rng: () => rngCalls[idx++] ?? 0.99 },
    );

    // Stop at station
    const enter = ctrl.step(0.1, 100, 0, true, 4);
    expect(enter.requestDoorsOpen).toBe(true);

    // Wait 20s until departure time is reached; departure melody plays once around t=15..16s
    let melodyCount = 0;
    let incidentEvent: string | undefined;
    for (let i = 0; i < 205; i++) {
      const act = ctrl.step(0.1, 100, 0, false, 4);
      if (act.playRouteSoundKey === 'dep_melody') melodyCount += 1;
      if (act.doorEvent) {
        incidentEvent = act.doorEvent;
        break;
      }
    }
    expect(melodyCount).toBe(1);
    expect(incidentEvent).toBe('door_reopen');
    expect(idx).toBe(2); // Both RNG checks ran independently!

    const hudDuringIncident = ctrl.getHudSnapshot(100);
    expect(hudDuringIncident.phase).toBe('boarding');
    expect(hudDuringIncident.activeDoorEvent).toBe('door_reopen');
    // Real countdown must be ~9s (4s stuck + 5s reopen), NOT 0s!
    expect(hudDuringIncident.dwellRemainingSec).toBeGreaterThan(8.5);

    // Step 4s: still boarding (must NOT depart prematurely)
    for (let i = 0; i < 40; i++) {
      ctrl.step(0.1, 100, 0, false, 4);
    }
    expect(ctrl.getHudSnapshot(100).phase).toBe('boarding');

    // Step remaining ~5.5s: melody replays and doors close for departure
    let replayed = false;
    let closed = false;
    for (let i = 0; i < 60; i++) {
      const act = ctrl.step(0.1, 100, 0, false, 4);
      if (act.playRouteSoundKey === 'dep_melody') replayed = true;
      if (act.requestDoorsClose) closed = true;
    }
    expect(replayed).toBe(true);
    expect(closed).toBe(true);
    expect(ctrl.getHudSnapshot(100).phase).toBe('ready_to_depart');
  });

  it('R2-L34 & R2-L36: resetToDistance uses target.marginMax, holdingForSignal gates on dwell readiness, overrun lastStopRecord does not overwrite', () => {
    const st = makeStop({
      distance: 100,
      marginMax: 20, // > hardcoded 5m
      defaultTimeSec: 12 * 3600,
      departureTimeSec: 12 * 3600 + 10,
      stoppageTimeSec: 10,
      signalFlag: 1,
    });
    const ctrl = new StationController([st]);
    // Reset at 112m (within 100 + marginMax=120m): should still target st1!
    ctrl.resetToDistance(112);
    expect(ctrl.getHudSnapshot(112).nextStop?.stationKey).toBe('st1');

    // Enter boarding at 100m with red signal (0): holdingForSignal must be false while dwell is not yet done
    ctrl.resetToDistance(100);
    ctrl.step(0.1, 100, 0, true, 0);
    ctrl.step(0.1, 100, 0, false, 0);
    expect(ctrl.getHudSnapshot(100).holdingForSignal).toBe(false);

    // After 10s dwell + departure time reached with red signal: holdingForSignal becomes true
    for (let i = 0; i < 105; i++) {
      ctrl.step(0.1, 100, 0, false, 0);
    }
    expect(ctrl.getHudSnapshot(100).holdingForSignal).toBe(true);

    // Overrun: initial offsetM recorded once and preserved across subsequent overrun ticks
    ctrl.resetToDistance(0);
    ctrl.step(0.1, 125, 30, true, 4); // offsetM = +25 (> marginMax 20)
    const firstOverrunOffset = ctrl.getHudSnapshot(125).lastStopRecord?.offsetM;
    expect(firstOverrunOffset).toBe(25);
    ctrl.step(0.1, 140, 30, true, 4); // offsetM = +40
    expect(ctrl.getHudSnapshot(140).lastStopRecord?.offsetM).toBe(25);
  });

  it('R2-M36: StationController.advanceClock advances simTimeSec cleanly during flythrough', () => {
    const ctrl = new StationController([makeStop({ defaultTimeSec: 3600 })]);
    const t0 = ctrl.getSimTimeSec();
    ctrl.advanceClock(0.05);
    expect(ctrl.getSimTimeSec()).toBeCloseTo(t0 + 0.05, 6);
    ctrl.advanceClock(Number.NaN);
    expect(ctrl.getSimTimeSec()).toBeCloseTo(t0 + 0.05, 6);
  });

  it('R2-M35, R2-L35 & R2-L38: AiTrainManager uses targetStop decel, sanitizes accel/empty stops, and avoids backward snap on pass-through', () => {
    // R2-L35: Empty stops default position unified (800m in constructor & reset(0)) and NaN/0 accel sanitized
    const emptyMgr = new AiTrainManager([makeAiTrain({ stops: [] })]);
    const carsInit = emptyMgr.step(0.05, 800, 10, 500, 500);
    expect(carsInit.length).toBe(1);
    expect(carsInit[0]!.distanceM).toBeGreaterThanOrEqual(800);

    // R2-M35 & R2-L38: Fast pass-through waypoint does not snap backward, and target stop uses targetStop.decelKmhPerSec
    const train = makeAiTrain({
      stops: [
        { distance: 0, decelKmhPerSec: 1.0, stopDurationSec: 0, accelKmhPerSec: 0, maxSpeedKmh: 72 }, // 20 m/s, 0 accel sanitized
        { distance: 15, decelKmhPerSec: 3.6, stopDurationSec: 0, accelKmhPerSec: 3.6, maxSpeedKmh: 72 }, // pass-through
        { distance: 120, decelKmhPerSec: 10.8, stopDurationSec: 10, accelKmhPerSec: 3.6, maxSpeedKmh: 72 }, // high decel = 3.0 m/s^2
      ],
    });
    const mgr = new AiTrainManager([train]);
    mgr.reset(0);
    let prevDist = -1;
    let passed15 = false;
    for (let i = 0; i < 520; i++) {
      const cars = mgr.step(0.05, 60, 10 + i * 0.05, 300, 300);
      if (cars.length === 0) continue;
      const d = cars[0]!.distanceM;
      if (prevDist >= 0) {
        // R2-L38: Distance must never snap backward at pass-through waypoint (15m)
        expect(d).toBeGreaterThanOrEqual(prevDist - 1e-6);
      }
      if (d > 16) passed15 = true;
      prevDist = d;
    }
    expect(passed15).toBe(true);
    // Reached stop 120m using targetStop.decelKmhPerSec (10.8 km/h/s)
    expect(prevDist).toBeCloseTo(120, 0);
  });

  it('R2-M37: worldOffsetToTrackLocalX rotates world (dx, dz) into own-track local frame by -ownYaw', () => {
    // Own track heading +X (yaw = +pi/2): own right axis is -Z (0, 0, -1).
    // An adjacent track 4m to the right is at dz = -4, dx = 0 -> local X should be +4.
    const localRight = worldOffsetToTrackLocalX(0, -4, Math.PI / 2, 0);
    expect(localRight).toBeCloseTo(4, 5);
    // Own track heading -Z (yaw = pi): own right axis is -X (-1, 0, 0).
    // An adjacent track at dx = -3.8, dz = 0 with emitter offset +0.2 -> local X = +4.0.
    const localReverse = worldOffsetToTrackLocalX(-3.8, 0, Math.PI, 0.2);
    expect(localReverse).toBeCloseTo(4.0, 5);
  });
});
