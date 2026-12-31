import type { StationStop } from '../parsers/map/index.ts';

export type StationPhase =
  | 'running'
  | 'approaching'
  | 'boarding'
  | 'ready_to_depart'
  | 'overrun'
  | 'completed';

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
}

/**
 * Manages BVE 5/6 simulation clock, station approach/stop accuracy evaluation,
 * dwell countdown, and arrival/departure melody triggers.
 */
export class StationController {
  private readonly stations: readonly StationStop[];
  private simTimeSec = 12 * 3600;
  private currentIndex = 0;
  private phase: StationPhase = 'running';
  private dwellElapsedSec = 0;
  private arrivalSoundPlayed = false;
  private departureSoundPlayed = false;
  private lastStopRecord: StationStopRecord | null = null;
  private initialized = false;

  constructor(stations: readonly StationStop[]) {
    this.stations = stations;
    this.resetToDistance(stations[0]?.distance ?? 0);
  }

  private resolveInitialTimeSec(stationIdx: number): number {
    const st = this.stations[stationIdx];
    if (st) {
      if (st.defaultTimeSec !== null) return st.defaultTimeSec;
      if (st.arrivalTimeSec !== null) return st.arrivalTimeSec;
      if (st.departureTimeSec !== null) return Math.max(0, st.departureTimeSec - 30);
    }
    for (const s of this.stations) {
      if (s.defaultTimeSec !== null) return s.defaultTimeSec;
      if (s.departureTimeSec !== null) return Math.max(0, s.departureTimeSec - 30);
    }
    return 12 * 3600;
  }

  resetToDistance(distanceM: number): void {
    this.currentIndex = 0;
    for (let i = 0; i < this.stations.length; i++) {
      if (this.stations[i]!.distance >= distanceM - 5) {
        this.currentIndex = i;
        break;
      }
      this.currentIndex = i;
    }
    this.simTimeSec = this.resolveInitialTimeSec(this.currentIndex);
    this.phase = 'running';
    this.dwellElapsedSec = 0;
    this.arrivalSoundPlayed = false;
    this.departureSoundPlayed = false;
    this.lastStopRecord = null;
    this.initialized = true;
  }

  getSimTimeSec(): number {
    return this.simTimeSec;
  }

  step(dt: number, distanceM: number, speedKmh: number, doorsClosed: boolean): StationStepActions {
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
      const minDwellDone = this.dwellElapsedSec >= Math.min(target.stoppageTimeSec, 8);
      const depTimeReached =
        target.departureTimeSec === null || this.simTimeSec >= target.departureTimeSec;

      if (!this.departureSoundPlayed && target.departureSoundKey && minDwellDone) {
        const secsToDep =
          target.departureTimeSec !== null ? target.departureTimeSec - this.simTimeSec : 0;
        if (secsToDep <= 5) {
          this.departureSoundPlayed = true;
          actions.playRouteSoundKey = target.departureSoundKey;
        }
      }

      if (minDwellDone && depTimeReached) {
        this.phase = 'ready_to_depart';
        if (!doorsClosed) {
          actions.requestDoorsClose = true;
        }
      }
      return actions;
    }

    if (this.phase === 'ready_to_depart') {
      // Once train departs (> marginMax + 4m), advance to next station
      if (offsetM > target.marginMax + 4) {
        this.currentIndex += 1;
        this.phase = this.currentIndex >= this.stations.length ? 'completed' : 'running';
        this.dwellElapsedSec = 0;
        this.arrivalSoundPlayed = false;
        this.departureSoundPlayed = false;
      }
      return actions;
    }

    // Running / Approaching / Overrun
    if (!target.isPass && inMargin && isStopped) {
      const arrivalDeltaSec =
        target.arrivalTimeSec !== null ? Math.round(this.simTimeSec - target.arrivalTimeSec) : null;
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
      if (doorsClosed && target.doorSide !== 0) {
        actions.requestDoorsOpen = true;
      }
      return actions;
    }

    if (!target.isPass && offsetM > target.marginMax + 2) {
      // Overrun
      this.phase = 'overrun';
      this.lastStopRecord = {
        stationKey: target.stationKey,
        name: target.name,
        offsetM,
        passed: false,
        overrun: true,
        arrivalDeltaSec: null,
      };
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
      const byDwell = Math.max(0, Math.min(target.stoppageTimeSec, 8) - this.dwellElapsedSec);
      const byClock =
        target.departureTimeSec !== null ? Math.max(0, target.departureTimeSec - this.simTimeSec) : 0;
      dwellRemainingSec = Math.max(byDwell, byClock);
    }

    return {
      simTimeSec: this.simTimeSec,
      phase: this.phase,
      nextStop: target,
      remainingM,
      inStopMargin,
      dwellRemainingSec,
      lastStopRecord: this.lastStopRecord,
      timetable: this.stations,
      currentStopIndex: this.currentIndex,
    };
  }
}
