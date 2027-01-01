import type {
  BeaconEvent,
  ParsedRouteMap,
  PreTrainPassEvent,
  SectionEvent,
  SpeedLimitEvent,
} from '../../parsers/map/index.ts';
import type { AtsBeaconData } from './types.ts';

export interface SignalStepResult {
  /** Active signal aspect of the current block section */
  currentAspect: number;
  /** Index of the current block section (-1 if none) */
  currentSectionIndex: number;
  /** Distance to the next restrictive (aspect === 0) section ahead, or null */
  distanceToStopSignalM: number | null;
  /** Active route `SpeedLimit.Begin` value in km/h, or null */
  routeSpeedLimitKmh: number | null;
  /** Beacons crossed during this step */
  triggeredBeacons: AtsBeaconData[];
  /** Estimated preceding train distance (m), or null if no PreTrain data */
  preTrainDistanceM: number | null;
}

/**
 * Evaluates BVE 5/6 block sections (`Section.BeginNew`), preceding train (`PreTrain.Pass`),
 * ground beacons (`Beacon.Put`), and route speed limits (`SpeedLimit.Begin`/`End`).
 */
export class SignalManager {
  private readonly sections: readonly SectionEvent[];
  private readonly beacons: readonly BeaconEvent[];
  private readonly preTrainPasses: readonly PreTrainPassEvent[];
  private readonly speedLimits: readonly SpeedLimitEvent[];
  readonly signalSpeedLimits: ReadonlyMap<number, number>;

  private lastDistanceM: number | null = null;
  private lastSectionIndex = -1;

  constructor(map: Pick<
    ParsedRouteMap,
    'sections' | 'beacons' | 'preTrainPasses' | 'speedLimits' | 'signalSpeedLimits'
  >) {
    this.sections = map.sections;
    this.beacons = map.beacons;
    this.preTrainPasses = map.preTrainPasses;
    this.speedLimits = map.speedLimits;
    this.signalSpeedLimits = map.signalSpeedLimits;
  }

  /**
   * Heuristically detects whether this route uses ATC aspect codes (>= 10) vs standard ATS (0..4).
   */
  isAtcRoute(): boolean {
    for (const sec of this.sections) {
      for (const a of sec.aspects) {
        if (a >= 10) return true;
      }
    }
    return false;
  }

  reset(distanceM: number): void {
    this.lastDistanceM = distanceM;
    this.lastSectionIndex = this.findSectionIndex(distanceM);
  }

  /**
   * Interpolates the preceding train's distance along the route at `timeSec`.
   */
  samplePreTrainDistance(timeSec: number): number | null {
    const passes = this.preTrainPasses;
    if (passes.length === 0) return null;
    if (timeSec <= passes[0]!.timeSec) {
      // Before first pass time: keep it just ahead of the first pass point
      return passes[0]!.distance;
    }
    const last = passes[passes.length - 1]!;
    if (timeSec >= last.timeSec) {
      // Continue moving past the last defined pass point at ~20 m/s
      return last.distance + (timeSec - last.timeSec) * 20;
    }
    for (let i = 0; i < passes.length - 1; i++) {
      const a = passes[i]!;
      const b = passes[i + 1]!;
      if (timeSec >= a.timeSec && timeSec <= b.timeSec) {
        const dt = b.timeSec - a.timeSec;
        if (dt <= 1e-6) return b.distance;
        const t = (timeSec - a.timeSec) / dt;
        return a.distance + (b.distance - a.distance) * t;
      }
    }
    return last.distance;
  }

  findSectionIndex(distanceM: number): number {
    if (this.sections.length === 0) return -1;
    let idx = -1;
    for (let i = 0; i < this.sections.length; i++) {
      if (this.sections[i]!.distance <= distanceM) {
        idx = i;
      } else {
        break;
      }
    }
    return idx;
  }

  computeSectionAspect(sectionIndex: number, preTrainSectionIndex: number | null): number {
    if (sectionIndex < 0 || sectionIndex >= this.sections.length) {
      return this.isAtcRoute() ? 18 : 4; // Clear default
    }
    const aspects = this.sections[sectionIndex]!.aspects;
    if (aspects.length === 0) return this.isAtcRoute() ? 18 : 4;

    if (preTrainSectionIndex === null || preTrainSectionIndex < sectionIndex) {
      // No preceding train ahead -> clearest aspect
      return aspects[aspects.length - 1]!;
    }

    const gap = Math.max(0, preTrainSectionIndex - sectionIndex);
    return aspects[Math.min(gap, aspects.length - 1)]!;
  }

  sampleRouteSpeedLimit(distanceM: number): number | null {
    if (this.speedLimits.length === 0) return null;
    let limit: number | null = null;
    for (const ev of this.speedLimits) {
      if (ev.distance <= distanceM) {
        limit = ev.limitKmh;
      } else {
        break;
      }
    }
    return limit;
  }

  step(distanceM: number, timeSec: number): SignalStepResult {
    const preTrainDistanceM = this.samplePreTrainDistance(timeSec);
    const preTrainSecIdx =
      preTrainDistanceM !== null ? this.findSectionIndex(preTrainDistanceM) : null;
    const currentSectionIndex = this.findSectionIndex(distanceM);
    const currentAspect = this.computeSectionAspect(currentSectionIndex, preTrainSecIdx);
    const routeSpeedLimitKmh = this.sampleRouteSpeedLimit(distanceM);

    // Find distance to nearest stop signal (aspect === 0) ahead (including sections[0] before first section)
    let distanceToStopSignalM: number | null = null;
    const nextStartIdx = currentSectionIndex >= 0 ? currentSectionIndex + 1 : 0;
    for (let i = nextStartIdx; i < this.sections.length; i++) {
      if (this.sections[i]!.distance < distanceM) continue;
      const asp = this.computeSectionAspect(i, preTrainSecIdx);
      if (asp === 0 || asp === 10) {
        distanceToStopSignalM = Math.max(0, this.sections[i]!.distance - distanceM);
        break;
      }
    }

    // Collect beacons crossed during forward or reverse movement
    const triggeredBeacons: AtsBeaconData[] = [];
    if (this.lastDistanceM !== null && distanceM !== this.lastDistanceM) {
      const prevD = this.lastDistanceM;
      const forward = distanceM > prevD;
      for (const b of this.beacons) {
        const crossed = forward
          ? b.distance > prevD && b.distance <= distanceM
          : b.distance < prevD && b.distance >= distanceM;
        if (crossed) {
          // Resolve signed relative sectionIndex from the section containing the beacon itself
          const beaconSecIdx = this.findSectionIndex(b.distance);
          const rawSecIdx = beaconSecIdx + b.sectionIndex;
          const targetSecIdx =
            rawSecIdx >= 0 && rawSecIdx < this.sections.length ? rawSecIdx : -1;
          const targetAspect =
            targetSecIdx >= 0
              ? this.computeSectionAspect(targetSecIdx, preTrainSecIdx)
              : rawSecIdx >= this.sections.length
                ? (this.isAtcRoute() ? 18 : 4)
                : currentAspect;
          // Signed distance from train to referenced section boundary (negative if behind train)
          const targetDist =
            targetSecIdx >= 0 ? this.sections[targetSecIdx]!.distance - distanceM : 0;

          triggeredBeacons.push({
            type: b.type,
            signal: targetAspect,
            distance: targetDist,
            optional: b.optional,
          });
        }
      }
      if (!forward && triggeredBeacons.length > 1) {
        triggeredBeacons.reverse();
      }
    }

    this.lastDistanceM = distanceM;
    this.lastSectionIndex = currentSectionIndex;

    return {
      currentAspect,
      currentSectionIndex,
      distanceToStopSignalM,
      routeSpeedLimitKmh,
      triggeredBeacons,
      preTrainDistanceM,
    };
  }

  getLastSectionIndex(): number {
    return this.lastSectionIndex;
  }
}
