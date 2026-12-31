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
 * Standard BVE / Tokyu CS-ATC aspect-to-speed-limit fallback table (km/h).
 * Used when the route's `Signal.SpeedLimit` does not define a limit for an aspect index.
 */
const DEFAULT_ASPECT_SPEED_KMH: Readonly<Record<number, number | null>> = {
  0: 0, // R / 01 (Stop)
  1: 25, // YY
  2: 45, // Y
  3: 65, // YG
  4: null, // G (Clear)
  5: null,
  // Tokyu CS-ATC / ATC-P aspect codes (10..22)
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

/**
 * Maps an ATC speed limit (km/h) to Tokyu 9000 / standard CS-ATC cab panel lamp index (`ats101..ats113`).
 */
function atcLimitToLampIndex(limitKmh: number | null): number {
  if (limitKmh === null) return 113; // 110 km/h (clear)
  if (limitKmh <= 0) return 101;
  if (limitKmh <= 15) return 102;
  if (limitKmh <= 25) return 104;
  if (limitKmh <= 35) return 105;
  if (limitKmh <= 45) return 106;
  if (limitKmh <= 55) return 107;
  if (limitKmh <= 65) return 108;
  if (limitKmh <= 75) return 109;
  if (limitKmh <= 85) return 110;
  if (limitKmh <= 95) return 111;
  if (limitKmh <= 105) return 112;
  return 113;
}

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
 * - **ATC** (CS-ATC / Tokyu ATC-P compatible): continuous speed supervision with automatic service/EB braking & ding
 * - **ATS-P**: real-time parabolic braking curve to next stop signal with automatic service brake & release
 * - **ATS-SN**: 5-second alarm bell on red approach beacon (`Space`/`Insert` to confirm, `Home` to reset EB)
 */
export class StandardSafetyPlugin implements ISafetyPlugin {
  private spec: AtsVehicleSpec = {
    brakeNotches: 7,
    powerNotches: 4,
    atsNotch: 1,
    b67Notch: 5,
    cars: 8,
  };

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

  // ATS-SN state
  private snAlarmActive = false;
  private snAlarmTimerSec = 0;
  private snEbLatched = false;
  private snChimePending = false;

  // ATC state
  private atcDingPending = false;
  private atcBrakeActive = false;

  // ATS-P state
  private atspPatternSpeedKmh: number | null = null;
  private atspBrakeActive = false;

  // Timing & HUD
  private lastTimeMs: number | null = null;
  private lastIntervention: SafetyIntervention = 'none';
  private lastEffectiveLimitKmh: number | null = null;

  load(spec: AtsVehicleSpec): void {
    this.setVehicleSpec(spec);
  }

  setVehicleSpec(spec: AtsVehicleSpec): void {
    this.spec = { ...spec };
  }

  initialize(brake: number): void {
    this.driverBrake = brake;
    this.driverPower = 0;
    this.snAlarmActive = false;
    this.snAlarmTimerSec = 0;
    this.snEbLatched = false;
    this.snChimePending = false;
    this.atcDingPending = false;
    this.atcBrakeActive = false;
    this.atspPatternSpeedKmh = null;
    this.atspBrakeActive = false;
    this.lastTimeMs = null;
    this.lastIntervention = 'none';
  }

  setMode(mode: SafetyMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.snAlarmActive = false;
    this.snAlarmTimerSec = 0;
    this.snEbLatched = false;
    this.atcBrakeActive = false;
    this.atspBrakeActive = false;
    this.atspPatternSpeedKmh = null;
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
  }): void {
    this.routeSpeedLimitKmh = ctx.routeSpeedLimitKmh;
    this.distanceToStopSignalM = ctx.distanceToStopSignalM;
    this.stationInRange = ctx.stationInRange;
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
      this.prevSignalAspect = this.signalAspect;
      this.signalAspect = signal;
    }
  }

  setBeaconData(beacon: AtsBeaconData): void {
    if (this.mode === 'ATS-SN') {
      // Type 0: ATS-SN long-range approach beacon (triggers 5s alarm when signal is red)
      if (beacon.type === 0 && beacon.signal === 0 && !this.snEbLatched) {
        this.snAlarmActive = true;
        this.snAlarmTimerSec = 5.0;
      }
      // Type 1: ATS-SN immediate stop beacon
      if (beacon.type === 1 && beacon.signal === 0) {
        this.snEbLatched = true;
        this.snAlarmActive = false;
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
      // ATS復帰 (Reset) — allowed when stopped and brake applied
      if (this.snEbLatched) {
        this.snEbLatched = false;
        this.snAlarmActive = false;
        this.snChimePending = true;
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
    const ebNotch = this.spec.brakeNotches + 1;

    const signalLimitKmh = resolveAspectSpeedLimit(this.signalAspect, this.routeSignalSpeedLimits);
    let effectiveLimitKmh: number | null = signalLimitKmh;
    if (this.routeSpeedLimitKmh !== null) {
      effectiveLimitKmh =
        effectiveLimitKmh === null
          ? this.routeSpeedLimitKmh
          : Math.min(effectiveLimitKmh, this.routeSpeedLimitKmh);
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
      if (effectiveLimitKmh === 0 && absSpeedKmh > 1.0) {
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
      // Compute parabolic braking curve to next stop signal if within 600 m
      if (this.distanceToStopSignalM !== null && this.distanceToStopSignalM <= 600) {
        const dEff = Math.max(0, this.distanceToStopSignalM - 15);
        const patternMs = Math.sqrt(2 * 0.72 * dEff);
        this.atspPatternSpeedKmh = Math.min(130, patternMs * 3.6);
      }
      const pLimit =
        this.atspPatternSpeedKmh !== null
          ? effectiveLimitKmh !== null
            ? Math.min(effectiveLimitKmh, this.atspPatternSpeedKmh)
            : this.atspPatternSpeedKmh
          : effectiveLimitKmh;

      if (pLimit !== null && absSpeedKmh > pLimit + 1.0) {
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

    // Populate standard BVE / Tokyu 9000 `ats*` panel indices (0..255)
    panel.fill(0);
    // ats51: Brake command needle (0 = release, 1..7 = service notches, 8..10 = EB)
    panel[51] = outBrake >= ebNotch ? Math.max(8, ebNotch) : outBrake;
    // ATS lamps
    panel[11] = this.mode !== 'ATC' ? 1 : 0;
    panel[12] = this.mode !== 'ATC' && intervention !== 'none' ? 1 : 0;
    // CS-ATC lamps
    panel[19] = this.mode === 'ATC' ? 1 : 0;
    panel[21] = this.mode === 'ATC' ? 1 : 0;
    panel[22] = this.mode === 'ATC' && intervention === 'emergency' ? 1 : 0;
    panel[23] = this.mode === 'ATC' && intervention === 'service' ? 1 : 0;
    // Stopped / station stop lamps
    panel[251] = absSpeedKmh < 0.5 ? 1 : 0;
    panel[254] = this.stationInRange && absSpeedKmh < 0.5 ? 1 : 0;
    // ATC speed aspect lamp (ats101..ats113)
    if (this.mode === 'ATC') {
      const lampIdx = atcLimitToLampIndex(effectiveLimitKmh);
      panel[lampIdx] = 1;
    }
    // Master controller key & reverser switch
    panel[92] = 1;
    panel[72] = this.mode === 'ATC' ? 1 : 0;
    panel[81] = this.driverReverser + 1;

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
      statusText = this.mode === 'ATS-SN' ? 'ATS非常動作 — Homeで復帰' : 'ATC非常動作';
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
