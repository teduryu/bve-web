import type { AiTrainCar, AiTrainDefinition } from '../parsers/map/index.ts';
import { signedTimeDiffSec } from './stationController.ts';

export type AiTrainPhase = 'waiting' | 'running' | 'dwelling' | 'finished';

export interface ActiveAiCarInstance {
  /** Unique key: `${trainKey}#${carIndex}` */
  instanceKey: string;
  trainKey: string;
  trackKey: string;
  direction: 1 | -1;
  structureKey: string;
  distanceM: number;
  /** Longitudinal car model offset along its travel axis (m, from `bvets train` `z = ...`) */
  zOffsetM: number;
  span: number;
  speedKmh: number;
}

export interface ActiveAiSound3DInstance {
  /** Unique key: `${trainKey}#s3d#${soundIndex}` */
  instanceKey: string;
  trainKey: string;
  trackKey: string;
  direction: 1 | -1;
  soundKey: string;
  distanceM: number;
  x: number;
  y: number;
  /** Signed track velocity in m/s (`speedMs * direction`) for Doppler shift */
  velocityTrackMs: number;
}

interface AiTrainRuntime {
  def: AiTrainDefinition;
  phase: AiTrainPhase;
  headDistanceM: number;
  speedMs: number;
  nextStopIdx: number;
  dwellRemainingSec: number;
  maxSpeedMs: number;
  accelMs2: number;
  decelMs2: number;
}

const PROXIMITY_ACTIVATION_M = 2100;
const DESPAWN_BEHIND_M = 450;
const DESPAWN_FORWARD_M = PROXIMITY_ACTIVATION_M + 500;

function sanitizePositiveRateMs2(kmhPerSec: number | undefined, fallbackKmhPerSec: number): number {
  const v = kmhPerSec !== undefined && Number.isFinite(kmhPerSec) && kmhPerSec > 0 ? kmhPerSec : fallbackKmhPerSec;
  return Math.max(0.2, v / 3.6);
}

/**
 * Simulates BVE 5/6 `Train[]` AI oncoming & adjacent trains along their assigned tracks,
 * including `Stop(decel, duration, accel, maxSpeed)` waypoints and articulated car offsets.
 */
export class AiTrainManager {
  private readonly runtimes: AiTrainRuntime[] = [];
  private activeSounds3D: ActiveAiSound3DInstance[] = [];

  constructor(trains: readonly AiTrainDefinition[]) {
    for (const def of trains) {
      if (def.cars.length === 0) continue;
      const firstStop = def.stops[0];
      this.runtimes.push({
        def,
        phase: 'waiting',
        headDistanceM: firstStop?.distance ?? 800,
        speedMs: 0,
        nextStopIdx: 0,
        dwellRemainingSec: 0,
        maxSpeedMs: Math.max(0, (Number.isFinite(firstStop?.maxSpeedKmh) ? firstStop!.maxSpeedKmh : 55) / 3.6),
        accelMs2: sanitizePositiveRateMs2(firstStop?.accelKmhPerSec, 3.0),
        decelMs2: sanitizePositiveRateMs2(firstStop?.decelKmhPerSec, 2.5),
      });
    }
  }

  get totalTrains(): number {
    return this.runtimes.length;
  }

  reset(playerDistanceM: number): void {
    this.activeSounds3D = [];
    for (const rt of this.runtimes) {
      const firstStop = rt.def.stops[0];
      rt.phase = 'waiting';
      rt.headDistanceM = firstStop?.distance ?? playerDistanceM + 800;
      rt.speedMs = 0;
      rt.nextStopIdx = 0;
      rt.dwellRemainingSec = 0;
      rt.maxSpeedMs = Math.max(0, (Number.isFinite(firstStop?.maxSpeedKmh) ? firstStop!.maxSpeedKmh : 55) / 3.6);
      rt.accelMs2 = sanitizePositiveRateMs2(firstStop?.accelKmhPerSec, 3.0);
      rt.decelMs2 = sanitizePositiveRateMs2(firstStop?.decelKmhPerSec, 2.5);
    }
  }

  /**
   * Advances all AI trains by `dt` seconds and returns articulated car instances
   * currently within `[playerDistanceM - behindM, playerDistanceM + forwardM]`.
   */
  step(
    dt: number,
    playerDistanceM: number,
    simTimeSec: number,
    behindM = 200,
    forwardM = 700,
  ): ActiveAiCarInstance[] {
    const safeDt = Math.max(0, Math.min(0.1, dt));
    const visibleCars: ActiveAiCarInstance[] = [];
    const activeSounds: ActiveAiSound3DInstance[] = [];

    for (const rt of this.runtimes) {
      const { def } = rt;

      if (rt.phase === 'waiting') {
        const shouldActivateByTime =
          def.enableTimeSec !== null && signedTimeDiffSec(simTimeSec, def.enableTimeSec) >= 0;
        const distToStart = Math.abs(rt.headDistanceM - playerDistanceM);
        const shouldActivateByProximity =
          def.enableTimeSec === null && distToStart <= PROXIMITY_ACTIVATION_M;

        if (shouldActivateByTime || shouldActivateByProximity) {
          const firstStop = def.stops[0];
          const firstDwell = firstStop && Number.isFinite(firstStop.stopDurationSec)
            ? Math.min(3600, Math.max(0, firstStop.stopDurationSec))
            : 0;
          if (firstDwell > 0) {
            rt.phase = 'dwelling';
            rt.dwellRemainingSec = firstDwell;
            rt.speedMs = 0;
            rt.nextStopIdx = 1;
          } else {
            rt.phase = 'running';
            rt.speedMs = 0;
            rt.nextStopIdx = def.stops.length > 1 ? 1 : def.stops.length;
          }
        } else {
          continue;
        }
      }

      if (rt.phase === 'finished') continue;

      if (rt.phase === 'dwelling') {
        rt.dwellRemainingSec = Math.max(0, rt.dwellRemainingSec - safeDt);
        rt.speedMs = 0;
        if (rt.dwellRemainingSec <= 0) {
          rt.phase = 'running';
        }
      } else if (rt.phase === 'running') {
        const targetStop = def.stops[rt.nextStopIdx];
        const effDecel = targetStop
          ? sanitizePositiveRateMs2(targetStop.decelKmhPerSec, rt.decelMs2 * 3.6)
          : Math.max(0.2, rt.decelMs2);
        if (targetStop) {
          const remaining = (targetStop.distance - rt.headDistanceM) * def.direction;
          const brakingDist = (rt.speedMs * rt.speedMs) / (2 * effDecel);
          const nextMaxSpeedMs = Math.max(
            0,
            (Number.isFinite(targetStop.maxSpeedKmh) ? targetStop.maxSpeedKmh : rt.maxSpeedMs * 3.6) / 3.6,
          );
          const slowdownDist =
            rt.speedMs > nextMaxSpeedMs
              ? (rt.speedMs * rt.speedMs - nextMaxSpeedMs * nextMaxSpeedMs) / (2 * effDecel)
              : 0;

          if (remaining <= 1.0) {
            // Reached stop waypoint
            rt.maxSpeedMs = nextMaxSpeedMs;
            rt.accelMs2 = sanitizePositiveRateMs2(targetStop.accelKmhPerSec, rt.accelMs2 * 3.6);
            rt.decelMs2 = effDecel;
            rt.nextStopIdx += 1;
            const dwellSec = Number.isFinite(targetStop.stopDurationSec)
              ? Math.min(3600, Math.max(0, targetStop.stopDurationSec))
              : 0;
            if (dwellSec > 0) {
              rt.headDistanceM = targetStop.distance;
              rt.phase = 'dwelling';
              rt.dwellRemainingSec = dwellSec;
              rt.speedMs = 0;
            }
          } else if (targetStop.stopDurationSec > 0 && remaining <= brakingDist + 3) {
            // Decelerate smoothly into station stop
            rt.speedMs = Math.max(0.5, rt.speedMs - effDecel * safeDt);
          } else if (
            targetStop.stopDurationSec <= 0 &&
            nextMaxSpeedMs > 0 &&
            rt.speedMs > nextMaxSpeedMs &&
            remaining <= slowdownDist + 3
          ) {
            // Decelerate ahead of pass-through speed reduction (ignore maxSpeed=0 so train never deadlocks)
            rt.speedMs = Math.max(nextMaxSpeedMs, rt.speedMs - effDecel * safeDt);
          } else if (rt.speedMs < rt.maxSpeedMs) {
            rt.speedMs = Math.min(rt.maxSpeedMs, rt.speedMs + rt.accelMs2 * safeDt);
          } else if (rt.speedMs > rt.maxSpeedMs) {
            rt.speedMs = Math.max(rt.maxSpeedMs, rt.speedMs - effDecel * safeDt);
          }
        } else {
          // Cruise smoothly past final waypoint
          if (rt.speedMs < rt.maxSpeedMs) {
            rt.speedMs = Math.min(rt.maxSpeedMs, rt.speedMs + rt.accelMs2 * safeDt);
          }
        }

        rt.headDistanceM += def.direction * rt.speedMs * safeDt;
      }

      // Mark trains finished once well out of range past final waypoint
      if (def.direction < 0 && rt.headDistanceM < playerDistanceM - DESPAWN_BEHIND_M) {
        rt.phase = 'finished';
        continue;
      }
      if (
        def.direction > 0 &&
        rt.nextStopIdx >= def.stops.length &&
        Math.abs(rt.headDistanceM - playerDistanceM) > DESPAWN_FORWARD_M
      ) {
        rt.phase = 'finished';
        continue;
      }

      // Emit visible articulated cars (pad visibility window by car span to prevent edge popping)
      const minVis = playerDistanceM - behindM;
      const maxVis = playerDistanceM + forwardM;
      const cars: readonly AiTrainCar[] = def.cars;
      for (let i = 0; i < cars.length; i++) {
        const car = cars[i]!;
        const pad = Math.abs(car.span || 20);
        // For oncoming trains (dir=-1), car offsets trail behind the head in +distance direction
        const carDist = rt.headDistanceM + car.distance * def.direction;
        if (carDist >= minVis - pad && carDist <= maxVis + pad) {
          visibleCars.push({
            instanceKey: `${def.key}#${i}`,
            trainKey: def.key,
            trackKey: def.trackKey,
            direction: def.direction,
            structureKey: car.structureKey,
            distanceM: carDist,
            zOffsetM: Number.isFinite(car.z) ? car.z : 0,
            span: Math.max(1, car.span > 0 ? car.span : 20),
            speedKmh: rt.speedMs * 3.6,
          });
        }
      }

      // Emit active AI train [sound3d] emitters (`A-06`)
      const sounds3D = def.sounds3D ?? [];
      for (let j = 0; j < sounds3D.length; j++) {
        const s3d = sounds3D[j]!;
        const sDist = rt.headDistanceM + s3d.distance * def.direction;
        if (sDist >= minVis && sDist <= maxVis) {
          activeSounds.push({
            instanceKey: `${def.key}#s3d#${j}`,
            trainKey: def.key,
            trackKey: def.trackKey,
            direction: def.direction,
            soundKey: s3d.soundKey,
            distanceM: sDist,
            x: s3d.x,
            y: s3d.y,
            velocityTrackMs: rt.speedMs * def.direction,
          });
        }
      }
    }

    this.activeSounds3D = activeSounds;
    return visibleCars;
  }

  getActiveSounds3D(): readonly ActiveAiSound3DInstance[] {
    return this.activeSounds3D;
  }

  getActiveTrainCount(): number {
    let n = 0;
    for (const rt of this.runtimes) {
      if (rt.phase === 'running' || rt.phase === 'dwelling') n += 1;
    }
    return n;
  }
}
