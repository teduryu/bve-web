import type { StationStop } from '../parsers/map/index.ts';

export type StationPhase =
  | 'running'
  | 'approaching'
  | 'boarding'
  | 'ready_to_depart'
  | 'overrun'
  | 'completed';

export type StationDoorEvent = 'door_reopen' | 'stuck_in_door';

export interface StationStopRecord {
  stationKey: string;
  name: string;
  offsetM: number;
  passed: boolean;
  overrun: boolean;
  arrivalDeltaSec: number | null;
}

export interface StationHudSnapshot {
  simTimeSec: number;
  phase: StationPhase;
  nextStop: StationStop | null;
  /** Signed distance remaining to target stop mark (positive = before mark, negative = past mark) */
  remainingM: number | null;
  /** True when the train is inside the target stop's [marginMin, marginMax] window */
  inStopMargin: boolean;
  /** Remaining dwell seconds while boarding */
  dwellRemainingSec: number;
  /** True when departure is held by `signalFlag` while departure signal aspect is 0 (red) */
  holdingForSignal: boolean;
  /** Active door incident (`door_reopen` or `stuck_in_door`) while incident countdown is running */
  activeDoorEvent: StationDoorEvent | null;
  /** Last evaluated stop accuracy record */
  lastStopRecord: StationStopRecord | null;
  /** Upcoming non-pass and pass stations for timetable HUD */
  timetable: readonly StationStop[];
  currentStopIndex: number;
}

export interface StationStepActions {
  /** Request automatic door open/close if applicable */
  requestDoorsOpen?: boolean;
  requestDoorsClose?: boolean;
  /** Optional route sound key to play (arrival chime / departure melody) */
  playRouteSoundKey?: string;
  /** Optional door incident triggered by `doorReopenProb` or `stuckInDoorProb` */
  doorEvent?: StationDoorEvent;
}

export interface StationControllerOptions {
  /** Optional RNG (`[0, 1)`) used for `doorReopenProb` / `stuckInDoorProb` (defaults to `Math.random`) */
  rng?: () => number;
}

const STUCK_IN_DOOR_DELAY_SEC = 4;
const DOOR_REOPEN_DELAY_SEC = 5;
const SECONDS_PER_DAY = 86400;

/**
 * Computes signed time difference `aSec - bSec` wrapped into `[-43200, 43200)` seconds
 * so schedules crossing midnight (e.g., 23:58:00 -> 00:02:00) remain monotonic.
 */
export function signedTimeDiffSec(aSec: number, bSec: number): number {
  let diff = (aSec - bSec) % SECONDS_PER_DAY;
  if (diff >= SECONDS_PER_DAY / 2) diff -= SECONDS_PER_DAY;
  if (diff < -SECONDS_PER_DAY / 2) diff += SECONDS_PER_DAY;
  return diff;
}

/**
 * Computes effective minimum dwell time in seconds from `stoppageTimeSec`, `alightingTimeSec`,
 * and `passengers` boarding factor (without any artificial 8-second cap).
 */
export function computeEffectiveMinDwellSec(stop: StationStop): number {
  const baseStoppage = Math.max(0, stop.stoppageTimeSec);
  const alighting = Math.max(0, stop.alightingTimeSec ?? 0);
  const passengers = Math.max(0, stop.passengers ?? 0);
  if (alighting <= 0 && passengers <= 0) {
    return baseStoppage;
  }
  const passengerDwell = alighting + passengers * 5;
  return Math.max(baseStoppage, passengerDwell);
}

/**
 * Manages BVE 5/6 simulation clock, station approach/stop accuracy evaluation,
 * timetable-accurate dwell countdown, departure signal hold (`signalFlag`),
 * door incidents (`doorReopen` / `stuckInDoor`), and arrival/departure melody triggers.
 */
export class StationController {
  private readonly stations: readonly StationStop[];
  private readonly rng: () => number;
  private simTimeSec = 12 * 3600;
  private currentIndex = 0;
  private phase: StationPhase = 'running';
  private dwellElapsedSec = 0;
  private doorIncidentRemainingSec = 0;
  private activeDoorEvent: StationDoorEvent | null = null;
  private doorIncidentsChecked = false;
  private holdingForSignal = false;
  private arrivalSoundPlayed = false;
  private departureSoundPlayed = false;
  private lastStopRecord: StationStopRecord | null = null;
  private initialized = false;

  constructor(stations: readonly StationStop[], options?: StationControllerOptions) {
    this.stations = stations;
    this.rng = options?.rng ?? Math.random;
    this.resetToDistance(stations[0]?.distance ?? 0);
  }

  private resolveInitialTimeSec(stationIdx: number): number {
    const st = this.stations[stationIdx];
    if (st) {
      if (st.defaultTimeSec !== null) return st.defaultTimeSec;
      if (st.arrivalTimeSec !== null) return st.arrivalTimeSec;
      if (st.departureTimeSec !== null) return (st.departureTimeSec - 30 + SECONDS_PER_DAY) % SECONDS_PER_DAY;
    }
    for (const s of this.stations) {
      if (s.defaultTimeSec !== null) return s.defaultTimeSec;
      if (s.departureTimeSec !== null) return (s.departureTimeSec - 30 + SECONDS_PER_DAY) % SECONDS_PER_DAY;
    }
    return 12 * 3600;
  }

  resetToDistance(distanceM: number): void {
    this.currentIndex = this.stations.length;
    for (let i = 0; i < this.stations.length; i++) {
      const st = this.stations[i]!;
      const marginMax = Math.max(0, Number.isFinite(st.marginMax) ? st.marginMax : 5);
      if (st.distance + marginMax >= distanceM) {
        this.currentIndex = i;
        break;
      }
    }
    this.simTimeSec = this.resolveInitialTimeSec(this.currentIndex);
    this.phase = this.currentIndex >= this.stations.length ? 'completed' : 'running';
    this.dwellElapsedSec = 0;
    this.doorIncidentRemainingSec = 0;
    this.activeDoorEvent = null;
    this.doorIncidentsChecked = false;
    this.holdingForSignal = false;
    this.arrivalSoundPlayed = false;
    this.departureSoundPlayed = false;
    this.lastStopRecord = null;
    this.initialized = true;
  }

  getSimTimeSec(): number {
    return this.simTimeSec;
  }

  /** Advances the world simulation clock during non-drive playback (e.g., flythrough). */
  advanceClock(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    this.simTimeSec += Math.min(0.1, dt);
  }

  step(
    dt: number,
    distanceM: number,
    speedKmh: number,
    doorsClosed: boolean,
    currentSignalAspect: number | null = null,
  ): StationStepActions {
    const safeDt = Math.max(0, Math.min(0.1, dt));
    this.simTimeSec += safeDt;
    const actions: StationStepActions = {};

    if (!this.initialized || this.stations.length === 0) return actions;

    // Advance past pass-through stations once passed
    while (this.currentIndex < this.stations.length) {
      const st = this.stations[this.currentIndex]!;
      if (st.isPass && distanceM > st.distance + 5) {
        this.currentIndex += 1;
        this.arrivalSoundPlayed = false;
        this.departureSoundPlayed = false;
        continue;
      }
      break;
    }

    if (this.currentIndex >= this.stations.length) {
      this.phase = 'completed';
      this.holdingForSignal = false;
      return actions;
    }

    const target = this.stations[this.currentIndex]!;
    const offsetM = distanceM - target.distance; // positive = past stop mark
    const remainingM = target.distance - distanceM;
    const inMargin = offsetM >= target.marginMin && offsetM <= target.marginMax;
    const isStopped = Math.abs(speedKmh) < 0.35;

    // Approach sound trigger (~80m before stop mark)
    if (
      !this.arrivalSoundPlayed &&
      target.arrivalSoundKey &&
      remainingM <= 80 &&
      remainingM >= -5 &&
      !target.isPass
    ) {
      this.arrivalSoundPlayed = true;
      actions.playRouteSoundKey = target.arrivalSoundKey;
    }

    if (this.phase === 'boarding') {
      this.dwellElapsedSec += safeDt;
      if (this.doorIncidentRemainingSec > 0) {
        this.doorIncidentRemainingSec = Math.max(0, this.doorIncidentRemainingSec - safeDt);
        if (this.doorIncidentRemainingSec <= 0) {
          this.activeDoorEvent = null;
        }
      }
      const requiredDwellSec = computeEffectiveMinDwellSec(target);
      const minDwellDone = this.dwellElapsedSec >= requiredDwellSec;
      const incidentDone = this.doorIncidentRemainingSec <= 0;
      const depTimeReached =
        target.departureTimeSec === null ||
        signedTimeDiffSec(this.simTimeSec, target.departureTimeSec) >= 0;
      const signalBlocksDeparture =
        (target.signalFlag ?? 0) !== 0 && (currentSignalAspect === 0 || currentSignalAspect === 10);
      this.holdingForSignal = minDwellDone && depTimeReached && incidentDone && signalBlocksDeparture;

      if (
        !this.departureSoundPlayed &&
        target.departureSoundKey &&
        minDwellDone &&
        incidentDone &&
        !signalBlocksDeparture
      ) {
        const secsToDep =
          target.departureTimeSec !== null
            ? signedTimeDiffSec(target.departureTimeSec, this.simTimeSec)
            : 0;
        if (secsToDep <= 5) {
          this.departureSoundPlayed = true;
          actions.playRouteSoundKey = target.departureSoundKey;
        }
      }

      if (minDwellDone && depTimeReached && incidentDone && !signalBlocksDeparture) {
        // Evaluate optional BVE Station List door incidents independently once right before closing doors
        if (!this.doorIncidentsChecked && target.doorSide !== 0) {
          this.doorIncidentsChecked = true;
          const reopenProb = Math.max(0, Math.min(1, target.doorReopenProb ?? 0));
          const stuckProb = Math.max(0, Math.min(1, target.stuckInDoorProb ?? 0));
          const stuckTriggered = stuckProb > 0 && this.rng() < stuckProb;
          const reopenTriggered = reopenProb > 0 && this.rng() < reopenProb;
          if (stuckTriggered || reopenTriggered) {
            let addedDelay = 0;
            if (stuckTriggered) addedDelay += STUCK_IN_DOOR_DELAY_SEC;
            if (reopenTriggered) {
              addedDelay += DOOR_REOPEN_DELAY_SEC;
              actions.requestDoorsOpen = true;
              this.departureSoundPlayed = false;
            }
            this.doorIncidentRemainingSec = addedDelay;
            const ev: StationDoorEvent = reopenTriggered ? 'door_reopen' : 'stuck_in_door';
            this.activeDoorEvent = ev;
            actions.doorEvent = ev;
            return actions;
          }
        }

        this.phase = 'ready_to_depart';
        this.holdingForSignal = false;
        this.activeDoorEvent = null;
        if (!doorsClosed && target.doorSide !== 0) {
          actions.requestDoorsClose = true;
        }
      }
      return actions;
    }

    this.holdingForSignal = false;

    if (this.phase === 'ready_to_depart') {
      // Advance once train departs with doors closed (> marginMax + 4m), or if train clears station (> 60m) even with doors open
      if ((doorsClosed && offsetM > target.marginMax + 4) || offsetM > Math.max(60, target.marginMax + 20)) {
        this.currentIndex += 1;
        this.phase = this.currentIndex >= this.stations.length ? 'completed' : 'running';
        this.dwellElapsedSec = 0;
        this.doorIncidentRemainingSec = 0;
        this.activeDoorEvent = null;
        this.doorIncidentsChecked = false;
        this.arrivalSoundPlayed = false;
        this.departureSoundPlayed = false;
      }
      return actions;
    }

    // Running / Approaching / Overrun
    if (!target.isPass && inMargin && isStopped) {
      const arrivalDeltaSec =
        target.arrivalTimeSec !== null
          ? Math.round(signedTimeDiffSec(this.simTimeSec, target.arrivalTimeSec))
          : null;
      this.lastStopRecord = {
        stationKey: target.stationKey,
        name: target.name,
        offsetM,
        passed: true,
        overrun: false,
        arrivalDeltaSec,
      };
      this.phase = 'boarding';
      this.dwellElapsedSec = 0;
      this.doorIncidentRemainingSec = 0;
      this.activeDoorEvent = null;
      this.doorIncidentsChecked = false;
      if (doorsClosed && target.doorSide !== 0) {
        actions.requestDoorsOpen = true;
      }
      return actions;
    }

    if (!target.isPass && offsetM > target.marginMax) {
      // Overrun — record once when entering overrun for this station
      if (this.phase !== 'overrun' || this.lastStopRecord?.stationKey !== target.stationKey) {
        this.lastStopRecord = {
          stationKey: target.stationKey,
          name: target.name,
          offsetM,
          passed: false,
          overrun: true,
          arrivalDeltaSec: null,
        };
      }
      this.phase = 'overrun';
      // If train keeps going past 60m beyond platform, advance to next station
      if (offsetM > 60) {
        this.currentIndex += 1;
        this.phase = this.currentIndex >= this.stations.length ? 'completed' : 'running';
        this.arrivalSoundPlayed = false;
        this.departureSoundPlayed = false;
      }
      return actions;
    }

    if (!target.isPass && remainingM <= 250 && remainingM >= -target.marginMax) {
      this.phase = 'approaching';
    } else {
      this.phase = 'running';
    }

    return actions;
  }

  getHudSnapshot(distanceM: number): StationHudSnapshot {
    const target =
      this.currentIndex < this.stations.length ? this.stations[this.currentIndex]! : null;
    const remainingM = target ? target.distance - distanceM : null;
    const offsetM = target ? distanceM - target.distance : 0;
    const inStopMargin =
      target !== null && !target.isPass && offsetM >= target.marginMin && offsetM <= target.marginMax;

    let dwellRemainingSec = 0;
    if (this.phase === 'boarding' && target) {
      const requiredDwellSec = computeEffectiveMinDwellSec(target);
      const byDwell = Math.max(0, requiredDwellSec - this.dwellElapsedSec);
      const byClock =
        target.departureTimeSec !== null
          ? Math.max(0, signedTimeDiffSec(target.departureTimeSec, this.simTimeSec))
          : 0;
      dwellRemainingSec = Math.max(byDwell, byClock, this.doorIncidentRemainingSec);
    }

    return {
      simTimeSec: this.simTimeSec,
      phase: this.phase,
      nextStop: target,
      remainingM,
      inStopMargin,
      dwellRemainingSec,
      holdingForSignal: this.holdingForSignal,
      activeDoorEvent: this.activeDoorEvent,
      lastStopRecord: this.lastStopRecord,
      timetable: this.stations,
      currentStopIndex: this.currentIndex,
    };
  }
}
