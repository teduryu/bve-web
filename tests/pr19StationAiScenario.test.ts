import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { parseScenarioText, selectWeightedPath } from '../src/audit/index.ts';
import {
  parseAiTrainFileText,
  parseRouteMapFromVfs,
  parseStationListText,
} from '../src/parsers/map/index.ts';
import { aiCarToThreeMatrix } from '../src/render/index.ts';
import type { TrackPose } from '../src/route/index.ts';
import {
  AiTrainManager,
  computeEffectiveMinDwellSec,
  StationController,
} from '../src/sim/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

describe('PR #19 — MS8 2/2: Station, AI Trains, Scenario Weights & AI Car Transform', () => {
  it('A-11: parses Station List signalFlag, alightingTime, passengers, doorReopen, stuckInDoor and flows into StationStop', async () => {
    const stationCsv = [
      'BveTs Station List 2.00',
      'sta1,渋谷,12:01:00,12:01:30,25,12:00:30,1,18,0.8,arr1,dep1,0.35,0.25',
    ].join('\n');

    const map = parseStationListText(stationCsv);
    const entry = map.get('sta1')!;
    expect(entry).toBeDefined();
    expect(entry.signalFlag).toBe(1);
    expect(entry.alightingTimeSec).toBe(18);
    expect(entry.passengers).toBeCloseTo(0.8, 5);
    expect(entry.arrivalSoundKey).toBe('arr1');
    expect(entry.departureSoundKey).toBe('dep1');
    expect(entry.doorReopenProb).toBeCloseTo(0.35, 5);
    expect(entry.stuckInDoorProb).toBeCloseTo(0.25, 5);

    const vfs = MemoryVfs.fromMap('pr19-station', {
      'stations.csv': stationCsv,
      'map.txt': [
        'BveTs Map 2.02',
        'Station.Load(stations.csv);',
        '200;',
        'Station[sta1].Put(-1, -4, 4);',
      ].join('\n'),
    });
    const parsed = await parseRouteMapFromVfs(vfs, 'map.txt');
    expect(parsed.stationStops).toHaveLength(1);
    const stop = parsed.stationStops[0]!;
    expect(stop.signalFlag).toBe(1);
    expect(stop.alightingTimeSec).toBe(18);
    expect(stop.passengers).toBeCloseTo(0.8, 5);
    expect(stop.doorReopenProb).toBeCloseTo(0.35, 5);
    expect(stop.stuckInDoorProb).toBeCloseTo(0.25, 5);
  });

  it('A-11 & A-12: honors full stoppageTime without 8s cap, signalFlag red-signal hold, and doorReopen/stuckInDoor', () => {
    const baseStop = {
      distance: 100,
      stationKey: 's1',
      name: '新宿',
      doorSide: -1,
      marginMin: -4,
      marginMax: 4,
      isPass: false,
      arrivalTimeSec: 12 * 3600,
      departureTimeSec: null,
      stoppageTimeSec: 20, // > 8s to verify 8s cap is removed
      defaultTimeSec: 12 * 3600,
      signalFlag: 1,
      alightingTimeSec: 18,
      passengers: 1.0, // 18 + 5 = 23s > 20s
      arrivalSoundKey: null,
      departureSoundKey: 'dep_melody',
      doorReopenProb: 0,
      stuckInDoorProb: 1.0, // deterministic trigger
    };
    expect(computeEffectiveMinDwellSec(baseStop)).toBe(23);

    const ctrl = new StationController([baseStop], { rng: () => 0.1 });

    // Stop at 100m -> boarding & open doors
    const openAct = ctrl.step(0.1, 100, 0, true, 0);
    expect(openAct.requestDoorsOpen).toBe(true);
    expect(ctrl.getHudSnapshot(100).phase).toBe('boarding');

    // After 10s (past old 8s cap!), still boarding with ~13s dwell remaining
    for (let i = 0; i < 100; i++) {
      ctrl.step(0.1, 100, 0, false, 4);
    }
    const midSnap = ctrl.getHudSnapshot(100);
    expect(midSnap.phase).toBe('boarding');
    expect(midSnap.dwellRemainingSec).toBeGreaterThan(12);

    // Advance another 15s (total 25s >= 23s) while departure signal is RED (aspect 0) -> held by signalFlag
    for (let i = 0; i < 150; i++) {
      ctrl.step(0.1, 100, 0, false, 0);
    }
    const heldSnap = ctrl.getHudSnapshot(100);
    expect(heldSnap.phase).toBe('boarding');
    expect(heldSnap.holdingForSignal).toBe(true);

    // Signal clears to green (aspect 4) -> triggers stuck_in_door incident (+4s delay) before closing
    const clearAct = ctrl.step(0.1, 100, 0, false, 4);
    expect(clearAct.doorEvent).toBe('stuck_in_door');
    expect(ctrl.getHudSnapshot(100).phase).toBe('boarding');

    // Advance 4.5s -> doors close and ready_to_depart
    let closed = false;
    for (let i = 0; i < 45; i++) {
      const a = ctrl.step(0.1, 100, 0, false, 4);
      if (a.requestDoorsClose) closed = true;
    }
    expect(closed).toBe(true);
    expect(ctrl.getHudSnapshot(100).phase).toBe('ready_to_depart');
  });

  it('A-13: AiTrainManager activates strictly on enableTimeSec, honors uncapped stopDurationSec, and accelerates smoothly from 0', () => {
    const mgr = new AiTrainManager([
      {
        key: 'ai_timed',
        filePath: 'ai.txt',
        trackKey: '1',
        direction: 1,
        enableTimeSec: 43210, // 12:00:10
        cars: [{ structureKey: 'car0', distance: 0, z: 3.5, span: 20 }],
        stops: [
          {
            distance: 50,
            decelKmhPerSec: 3.0,
            stopDurationSec: 25, // > old 12s cap
            accelKmhPerSec: 3.6, // 1.0 m/s^2
            maxSpeedKmh: 72,
          },
        ],
      },
    ]);

    // Before enableTimeSec, must NOT activate even though player is right next to it
    expect(mgr.step(0.1, 50, 43205)).toHaveLength(0);
    expect(mgr.getActiveTrainCount()).toBe(0);

    // At enableTimeSec (43210), activates in dwelling phase for full 25s
    const cStart = mgr.step(0.1, 50, 43210);
    expect(cStart).toHaveLength(1);
    expect(cStart[0]!.speedKmh).toBe(0);
    expect(cStart[0]!.zOffsetM).toBeCloseTo(3.5, 5);

    // After 15s (past old 12s cap), must still be dwelling at 0 km/h
    for (let i = 0; i < 150; i++) {
      mgr.step(0.1, 50, 43210 + (i + 1) * 0.1);
    }
    const cMidDwell = mgr.step(0.1, 50, 43225.2);
    expect(cMidDwell[0]!.speedKmh).toBe(0);

    // After remaining 10s (total 25.2s), starts accelerating smoothly from 0 at 3.6 km/h/s (1 m/s^2)
    for (let i = 0; i < 100; i++) {
      mgr.step(0.1, 50, 43225.3 + i * 0.1);
    }
    const cAfter1sAccel = mgr.step(0.1, 50, 43236.0);
    expect(cAfter1sAccel[0]!.speedKmh).toBeGreaterThan(0);
    expect(cAfter1sAccel[0]!.speedKmh).toBeLessThan(15); // smooth accel, not instant 70% jump
  });

  it('A-15: selects weighted scenario Route/Vehicle paths proportionally to *weight |', () => {
    const scenario = parseScenarioText(
      [
        'BveTs Scenario 2.00',
        'Route = routeA.txt * 1 | routeB.txt * 3',
        'Vehicle = vehA.txt * 2 | vehB.txt * 8',
      ].join('\n'),
    );

    expect(selectWeightedPath(scenario.routes, () => 0.0)?.path).toBe('routeA.txt');
    expect(selectWeightedPath(scenario.routes, () => 0.24)?.path).toBe('routeA.txt');
    expect(selectWeightedPath(scenario.routes, () => 0.26)?.path).toBe('routeB.txt');
    expect(selectWeightedPath(scenario.routes, () => 0.99)?.path).toBe('routeB.txt');

    expect(selectWeightedPath(scenario.vehicles, () => 0.19)?.path).toBe('vehA.txt');
    expect(selectWeightedPath(scenario.vehicles, () => 0.21)?.path).toBe('vehB.txt');
    expect(selectWeightedPath([])).toBeNull();
  });

  it('R-10: parses bvets train z offset (default 0, preserves explicit z) and aligns AI car heading & zOffsetM for dir=+1 and dir=-1', () => {
    const cars = parseAiTrainFileText(
      [
        'bvets train 0.01',
        '[structure]',
        'key=LeadCar',
        'distance=0',
        'z=0',
        'span=20',
        '[structure]',
        'key=OffsetCar',
        'distance=-20',
        'z=4.5',
        'span=18',
        '[structure]',
        'key=DefaultZCar',
        'distance=-40',
      ].join('\n'),
    );
    expect(cars).toHaveLength(3);
    expect(cars[0]!.z).toBe(0);
    expect(cars[1]!.z).toBeCloseTo(4.5, 5);
    expect(cars[1]!.span).toBe(18);
    expect(cars[2]!.z).toBe(0);
    expect(cars[2]!.span).toBe(20);

    // Straight level track along BVE +Z: p0=(0,0,100)
    const p0: TrackPose = {
      s: 100,
      x: 0,
      y: 0,
      z: 100,
      yaw: 0,
      pitch: 0,
      roll: 0,
      cant: 0,
      curvature: 0,
      gradientPermille: 0,
    };
    const pFwd: TrackPose = { ...p0, s: 120, z: 120 };
    const pRev: TrackPose = { ...p0, s: 80, z: 80 };

    // Forward train (+1) with zOffsetM = +5m -> Three.js Z moves from -100 to -105 (BVE z=105)
    const matFwd = aiCarToThreeMatrix(p0, pFwd, 1, 5);
    const posFwd = new THREE.Vector3().setFromMatrixPosition(matFwd);
    expect(posFwd.x).toBeCloseTo(0, 4);
    expect(posFwd.z).toBeCloseTo(-105, 4);

    // Oncoming train (-1) with zOffsetM = +5m -> faces BVE -Z (Three.js +Z), so +5m along travel moves Three.js Z from -100 to -95 (BVE z=95)
    const matRev = aiCarToThreeMatrix(p0, pRev, -1, 5);
    const posRev = new THREE.Vector3().setFromMatrixPosition(matRev);
    expect(posRev.x).toBeCloseTo(0, 4);
    expect(posRev.z).toBeCloseTo(-95, 4);

    // Verify oncoming local forward (-Z) points in Three.js +Z (toward decreasing distance)
    const localForward = new THREE.Vector3(0, 0, -1).applyMatrix4(
      new THREE.Matrix4().extractRotation(matRev),
    );
    expect(localForward.z).toBeCloseTo(1, 4);
  });
});
