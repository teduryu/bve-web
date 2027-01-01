import {
  GenericSafetyPanelMapper,
  type SafetyPanelMapper,
} from './panelMappers.ts';
import {
  ATS_CONSTANTSPEED_CONTINUE,
  ATS_SOUND_CONTINUE,
  ATS_SOUND_PLAY,
  ATS_SOUND_PLAYLOOPING,
  ATS_SOUND_STOP,
  AtsKey,
  type AtsBeaconData,
  type AtsHandles,
  type AtsVehicleSpec,
  type AtsVehicleState,
  type ISafetyPlugin,
  type SafetyHudSnapshot,
  type SafetyIntervention,
  type SafetyMode,
} from './types.ts';

/**
 * Standard BVE / CS-ATC aspect-to-speed-limit fallback table (km/h).
 * Used when the route's `Signal.SpeedLimit` does not define a limit for an aspect index.
 */
const DEFAULT_ASPECT_SPEED_KMH: Readonly<Record<number, number | null>> = {
  0: 0, // R / 01 (Stop)
  1: 25, // YY
  2: 45, // Y
  3: 65, // YG
  4: null, // G (Clear)
  5: null,
  // CS-ATC / ATC-P aspect codes (10..22)
  10: 0,
  11: 15,
  12: 25,
  13: 35,
  14: 45,
  15: 55,
  16: 65,
  17: 75,
  18: 90,
  19: 100,
  20: 105,
  21: 110,
  22: 120,
};

export function resolveAspectSpeedLimit(
  aspect: number,
  routeSignalSpeedLimits?: ReadonlyMap<number, number>,
): number | null {
  const fromRoute = routeSignalSpeedLimits?.get(aspect);
  if (fromRoute !== undefined) {
    return fromRoute;
  }
  if (aspect in DEFAULT_ASPECT_SPEED_KMH) {
    return DEFAULT_ASPECT_SPEED_KMH[aspect] ?? null;
  }
  return null;
}

export function formatSignalAspectLabel(aspect: number, mode: SafetyMode, limitKmh: number | null): string {
  if (mode === 'ATC') {
    if (limitKmh === 0) return 'ATC 01 (停止)';
    if (limitKmh !== null) return `ATC ${Math.round(limitKmh)}`;
    return 'ATC 進行';
  }
  switch (aspect) {
    case 0:
      return 'R (停止)';
    case 1:
      return 'YY (警戒 25)';
    case 2:
      return 'Y (注意 45)';
    case 3:
      return 'YG (減速 65)';
    default:
      return 'G (進行)';
  }
}

/**
 * Clean-room TypeScript standard safety system plugin implementing `ISafetyPlugin` (`atsplugin.h`):
 * - **ATC**: continuous speed supervision + beacon speed restrictions + automatic service/EB braking & ding
 * - **ATS-P**: real-time parabolic braking curve to next stop signal or ATS-P beacon + speed-limit beacons
 * - **ATS-SN**: 5-second alarm bell on red approach beacon (`Space`/`Insert` confirm, `Home` reset with stop + brake interlock)
 * - **Decoupled Panel Mapping (A-17)**: uses pluggable `SafetyPanelMapper` (`GenericSafetyPanelMapper` by default)
 */
export class StandardSafetyPlugin implements ISafetyPlugin {
  private spec: AtsVehicleSpec = {
    brakeNotches: 7,
    powerNotches: 4,
    atsNotch: 1,
    b67Notch: 5,
    cars: 8,
  };

  private panelMapper: SafetyPanelMapper;
  private mode: SafetyMode = 'ATS-P';
  private routeSignalSpeedLimits: ReadonlyMap<number, number> | undefined;

  private driverPower = 0;
  private driverBrake = 4;
  private driverReverser = 1;
  private doorsOpen = false;

  private signalAspect = 4;
  private prevSignalAspect = 4;
  private routeSpeedLimitKmh: number | null = null;
  private distanceToStopSignalM: number | null = null;
  private stationInRange = false;

  // Last known train motion for interlocks & beacon pattern tracking
  private lastAbsSpeedKmh = 0;
  private lastLocationM = 0;

  // ATS-SN state
  private snAlarmActive = false;
  private snAlarmTimerSec = 0;
  private snEbLatched = false;
  private snChimePending = false;

  // ATC state
  private atcDingPending = false;
  private atcBrakeActive = false;
  private atcBeaconLimitKmh: number | null = null;

  // ATS-P state
  private atspPatternSpeedKmh: number | null = null;
  private atspBrakeActive = false;
  private atspBeaconStopTargetM: number | null = null;
  private atspBeaconLimitKmh: number | null = null;
  private atspImmediateStop = false;

  // Timing & HUD
  private lastTimeMs: number | null = null;
  private lastIntervention: SafetyIntervention = 'none';
  private lastEffectiveLimitKmh: number | null = null;

  constructor(panelMapper?: SafetyPanelMapper) {
    this.panelMapper = panelMapper ?? new GenericSafetyPanelMapper();
  }

  setPanelMapper(mapper: SafetyPanelMapper): void {
    this.panelMapper = mapper;
  }

  getPanelMapper(): SafetyPanelMapper {
    return this.panelMapper;
  }

  load(spec: AtsVehicleSpec): void {
    this.setVehicleSpec(spec);
  }

  setVehicleSpec(spec: AtsVehicleSpec): void {
    this.spec = { ...spec };
  }

  initialize(brake: number): void {
    this.driverBrake = brake;
    this.driverPower = 0;
    this.lastAbsSpeedKmh = 0;
    this.lastLocationM = 0;
    this.snAlarmActive = false;
    this.snAlarmTimerSec = 0;
    this.snEbLatched = false;
    this.snChimePending = false;
    this.atcDingPending = false;
    this.atcBrakeActive = false;
    this.atcBeaconLimitKmh = null;
    this.atspPatternSpeedKmh = null;
    this.atspBrakeActive = false;
    this.atspBeaconStopTargetM = null;
    this.atspBeaconLimitKmh = null;
    this.atspImmediateStop = false;
    this.lastEffectiveLimitKmh = null;
    this.routeSpeedLimitKmh = null;
    this.distanceToStopSignalM = null;
    this.stationInRange = false;
    this.doorsOpen = false;
    this.prevSignalAspect = this.signalAspect;
    this.lastTimeMs = null;
    this.lastIntervention = 'none';
  }

  setMode(mode: SafetyMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.snAlarmActive = false;
    this.snAlarmTimerSec = 0;
    this.snEbLatched = false;
    this.snChimePending = false;
    this.atcDingPending = false;
    this.atcBrakeActive = false;
    this.atcBeaconLimitKmh = null;
    this.atspBrakeActive = false;
    this.atspPatternSpeedKmh = null;
    this.atspBeaconStopTargetM = null;
    this.atspBeaconLimitKmh = null;
    this.atspImmediateStop = false;
    this.lastIntervention = 'none';
  }

  getMode(): SafetyMode {
    return this.mode;
  }

  setRouteSignalSpeedLimits(limits: ReadonlyMap<number, number> | undefined): void {
    this.routeSignalSpeedLimits = limits;
  }

  setExternalContext(ctx: {
    routeSpeedLimitKmh: number | null;
    distanceToStopSignalM: number | null;
    stationInRange: boolean;
    locationM?: number;
  }): void {
    this.routeSpeedLimitKmh = ctx.routeSpeedLimitKmh;
    this.distanceToStopSignalM = ctx.distanceToStopSignalM;
    this.stationInRange = ctx.stationInRange;
    if (ctx.locationM !== undefined && Number.isFinite(ctx.locationM)) {
      this.lastLocationM = ctx.locationM;
    }
  }

  setPower(notch: number): void {
    this.driverPower = notch;
  }

  setBrake(notch: number): void {
    this.driverBrake = notch;
  }

  setReverser(pos: number): void {
    this.driverReverser = pos;
  }

  doorOpen(): void {
    this.doorsOpen = true;
  }

  doorClose(): void {
    this.doorsOpen = false;
  }

  hornBlow(_hornType: number): void {
    // No-op for baseline safety system
  }

  setSignal(signal: number): void {
    if (signal !== this.signalAspect) {
      if (this.mode === 'ATC') {
        this.atcDingPending = true;
      }
      // Note: Do NOT clear atspBeaconStopTargetM on arbitrary intermediate setSignal(> 0);
      // Type 3 beacons monitor a specific stop signal ahead and clear it via a Type 3 beacon with signal > 0
      // or when transitioning out of a red (0) block.
      if (this.mode === 'ATS-P' && this.signalAspect === 0 && signal > 0) {
        this.atspBeaconStopTargetM = null;
      }
      this.prevSignalAspect = this.signalAspect;
      this.signalAspect = signal;
    }
  }

  setBeaconData(beacon: AtsBeaconData): void {
    if (this.mode === 'ATS-SN') {
      // Type 0: ATS-SN long-range approach beacon (triggers 5s alarm when signal is red)
      if (beacon.type === 0 && beacon.signal === 0 && !this.snAlarmActive && !this.snEbLatched) {
        this.snAlarmActive = true;
        this.snAlarmTimerSec = 5.0;
      }
      // Type 1: ATS-SN immediate stop beacon
      if (beacon.type === 1 && beacon.signal === 0) {
        this.snEbLatched = true;
        this.snAlarmActive = false;
      }
      return;
    }

    if (this.mode === 'ATS-P') {
      // A-03: ATS-P pattern update beacon (type 3)
      if (beacon.type === 3) {
        if (beacon.signal === 0 && beacon.distance > 0) {
          this.atspBeaconStopTargetM = this.lastLocationM + beacon.distance;
        } else if (beacon.signal > 0) {
          this.atspBeaconStopTargetM = null;
          this.atspImmediateStop = false;
        }
      }
      // Type 4: ATS-P immediate stop beacon
      if (beacon.type === 4 && beacon.signal === 0) {
        this.atspImmediateStop = true;
      }
      // Type 5: ATS-P speed limit beacon (optional > 0 sets limit km/h, 0 clears)
      if (beacon.type === 5) {
        this.atspBeaconLimitKmh = beacon.optional > 0 ? beacon.optional : null;
      }
      return;
    }

    if (this.mode === 'ATC') {
      // A-03: ATC beacon speed restriction (type 3 / 5 / 10; optional > 0 sets limit km/h, 0 clears)
      if (beacon.type === 3 || beacon.type === 5 || beacon.type === 10) {
        const nextLim = beacon.optional > 0 ? beacon.optional : null;
        if (nextLim !== this.atcBeaconLimitKmh) {
          this.atcBeaconLimitKmh = nextLim;
          this.atcDingPending = true;
        }
      }
    }
  }

  keyDown(key: AtsKey): void {
    if (key === AtsKey.S || key === AtsKey.A1) {
      // ATS確認 (Confirm)
      if (this.snAlarmActive) {
        this.snAlarmActive = false;
        this.snAlarmTimerSec = 0;
        this.snChimePending = true;
      }
    } else if (key === AtsKey.B1) {
      // A-09: ATS復帰 (Reset) — strictly interlocked: train must be stopped AND brake >= atsNotch
      const minResetBrake = Math.max(1, this.spec.atsNotch);
      const canReset = this.lastAbsSpeedKmh <= 0.5 && this.driverBrake >= minResetBrake;
      if (this.snEbLatched && canReset) {
        this.snEbLatched = false;
        this.snAlarmActive = false;
        this.snChimePending = true;
      }
      if (this.atspImmediateStop && canReset) {
        this.atspImmediateStop = false;
      }
    }
  }

  keyUp(_key: AtsKey): void {
    // No-op
  }

  elapse(state: AtsVehicleState, panel: Int32Array, sound: Int32Array): AtsHandles {
    const dt =
      this.lastTimeMs !== null ? Math.max(0, Math.min(0.1, (state.timeMs - this.lastTimeMs) / 1000)) : 0;
    this.lastTimeMs = state.timeMs;

    // Reset sound commands to CONTINUE by default (atsplugin.h contract)
    for (let i = 0; i < sound.length; i++) {
      sound[i] = ATS_SOUND_CONTINUE;
    }

    const absSpeedKmh = Math.abs(state.speed);
    this.lastAbsSpeedKmh = absSpeedKmh;
    this.lastLocationM = state.location;
    const ebNotch = this.spec.brakeNotches + 1;

    const signalLimitKmh = resolveAspectSpeedLimit(this.signalAspect, this.routeSignalSpeedLimits);
    let effectiveLimitKmh: number | null = signalLimitKmh;
    if (this.routeSpeedLimitKmh !== null) {
      effectiveLimitKmh =
        effectiveLimitKmh === null
          ? this.routeSpeedLimitKmh
          : Math.min(effectiveLimitKmh, this.routeSpeedLimitKmh);
    }
    if (this.mode === 'ATC' && this.atcBeaconLimitKmh !== null) {
      effectiveLimitKmh =
        effectiveLimitKmh === null
          ? this.atcBeaconLimitKmh
          : Math.min(effectiveLimitKmh, this.atcBeaconLimitKmh);
    }
    if (this.mode === 'ATS-P' && this.atspBeaconLimitKmh !== null) {
      effectiveLimitKmh =
        effectiveLimitKmh === null
          ? this.atspBeaconLimitKmh
          : Math.min(effectiveLimitKmh, this.atspBeaconLimitKmh);
    }
    this.lastEffectiveLimitKmh = effectiveLimitKmh;

    let outBrake = this.driverBrake;
    let outPower = this.driverPower;
    let intervention: SafetyIntervention = 'none';
    this.atspPatternSpeedKmh = null;

    if (this.mode === 'ATC') {
      if (this.atcDingPending) {
        sound[2] = ATS_SOUND_PLAY;
        sound[4] = ATS_SOUND_PLAY;
        this.atcDingPending = false;
      }
      if (effectiveLimitKmh === 0) {
        // Unconditionally enforce power cut + EB hold on ATC stop aspect (0 / 10), even at <= 1.0 km/h
        outBrake = ebNotch;
        outPower = 0;
        intervention = 'emergency';
        this.atcBrakeActive = true;
      } else if (effectiveLimitKmh !== null && absSpeedKmh > effectiveLimitKmh + 1.0) {
        const overspeed = absSpeedKmh - effectiveLimitKmh;
        const targetAtcBrake =
          overspeed > 15
            ? this.spec.brakeNotches
            : Math.max(Math.min(4, this.spec.brakeNotches), Math.ceil(this.spec.brakeNotches * 0.7));
        outBrake = Math.max(this.driverBrake, targetAtcBrake);
        outPower = 0;
        intervention = 'service';
        this.atcBrakeActive = true;
      } else if (this.atcBrakeActive && effectiveLimitKmh !== null && absSpeedKmh > effectiveLimitKmh - 1.5) {
        // Hysteresis until speed drops 1.5 km/h below ATC limit
        outBrake = Math.max(this.driverBrake, Math.min(4, this.spec.brakeNotches));
        outPower = 0;
        intervention = 'service';
      } else {
        this.atcBrakeActive = false;
      }
      sound[0] = ATS_SOUND_STOP;
    } else if (this.mode === 'ATS-P') {
      // Combine route-known stop distance and ATS-P beacon stop target distance
      let stopDistM = this.distanceToStopSignalM;
      if (this.atspBeaconStopTargetM !== null) {
        const beaconRem = Math.max(0, this.atspBeaconStopTargetM - state.location);
        stopDistM = stopDistM !== null ? Math.min(stopDistM, beaconRem) : beaconRem;
      }
      if (stopDistM !== null && stopDistM <= 1000) {
        const dEff = Math.max(0, stopDistM - 15);
        const patternMs = Math.sqrt(2 * 0.72 * dEff);
        this.atspPatternSpeedKmh = Math.min(130, patternMs * 3.6);
      }
      const pLimit =
        this.atspPatternSpeedKmh !== null
          ? effectiveLimitKmh !== null
            ? Math.min(effectiveLimitKmh, this.atspPatternSpeedKmh)
            : this.atspPatternSpeedKmh
          : effectiveLimitKmh;

      if (this.atspImmediateStop) {
        outBrake = ebNotch;
        outPower = 0;
        intervention = 'emergency';
        this.atspBrakeActive = true;
      } else if (stopDistM !== null && stopDistM <= 0 && absSpeedKmh > 0.5) {
        // Pattern / stop-signal overrun: escalate to emergency brake
        outBrake = ebNotch;
        outPower = 0;
        intervention = 'emergency';
        this.atspBrakeActive = true;
      } else if (pLimit === 0) {
        // Zero-speed stop pattern: cut power and hold full service brake even from rest
        outBrake = Math.max(this.driverBrake, this.spec.brakeNotches);
        outPower = 0;
        intervention = 'service';
        this.atspBrakeActive = true;
      } else if (pLimit !== null && absSpeedKmh > pLimit + 1.0) {
        outBrake = Math.max(this.driverBrake, this.spec.brakeNotches);
        outPower = 0;
        intervention = 'service';
        this.atspBrakeActive = true;
      } else if (this.atspBrakeActive && pLimit !== null && absSpeedKmh > pLimit - 2.0) {
        outBrake = Math.max(this.driverBrake, this.spec.brakeNotches);
        outPower = 0;
        intervention = 'service';
      } else {
        this.atspBrakeActive = false;
      }
      sound[0] = ATS_SOUND_STOP;
    } else {
      // ATS-SN
      if (this.snAlarmActive) {
        this.snAlarmTimerSec = Math.max(0, this.snAlarmTimerSec - dt);
        sound[0] = ATS_SOUND_PLAYLOOPING;
        intervention = 'alarm';
        if (this.snAlarmTimerSec <= 0) {
          this.snAlarmActive = false;
          this.snEbLatched = true;
        }
      } else {
        sound[0] = ATS_SOUND_STOP;
      }

      if (this.snChimePending) {
        sound[1] = ATS_SOUND_PLAY;
        this.snChimePending = false;
      }

      if (this.snEbLatched) {
        outBrake = ebNotch;
        outPower = 0;
        intervention = 'emergency';
      }
    }

    // Interlock: prevent powering while doors are open
    if (this.doorsOpen) {
      outPower = 0;
    }

    this.lastIntervention = intervention;

    // A-17: Delegate panel writing to configured SafetyPanelMapper
    this.panelMapper.writePanel(panel, {
      mode: this.mode,
      intervention,
      effectiveLimitKmh,
      outBrake,
      ebNotch,
      driverReverser: this.driverReverser,
      absSpeedKmh,
      stationInRange: this.stationInRange,
    });

    return {
      brake: outBrake,
      power: outPower,
      reverser: this.driverReverser,
      constantSpeed: ATS_CONSTANTSPEED_CONTINUE,
    };
  }

  getHudState(): SafetyHudSnapshot {
    const label = formatSignalAspectLabel(this.signalAspect, this.mode, this.lastEffectiveLimitKmh);
    let statusText = '正常';
    if (this.lastIntervention === 'alarm') {
      statusText = `ATS警報 (${this.snAlarmTimerSec.toFixed(1)}s) — Spaceで確認`;
    } else if (this.lastIntervention === 'emergency') {
      statusText =
        this.mode === 'ATS-SN'
          ? 'ATS非常動作 — 停車・ブレーキ位置でHome復帰'
          : 'ATC/ATS-P非常動作';
    } else if (this.lastIntervention === 'service') {
      statusText = this.mode === 'ATC' ? 'ATC常用動作' : 'ATS-Pブレーキ動作';
    } else if (this.prevSignalAspect !== this.signalAspect) {
      statusText = '現示変化';
    }

    return {
      mode: this.mode,
      signalAspect: this.signalAspect,
      signalLabel: label,
      speedLimitKmh: this.lastEffectiveLimitKmh,
      patternSpeedKmh: this.atspPatternSpeedKmh,
      intervention: this.lastIntervention,
      alarmActive: this.snAlarmActive,
      statusText,
    };
  }
}
