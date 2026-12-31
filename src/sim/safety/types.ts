/**
 * `atsplugin.h`-compatible TypeScript types for BVE 5/6 safety system plugins (MS4).
 * Designed so native Windows `.dll` plugins bridged via local WebSocket (MS5+)
 * can implement the exact same `ISafetyPlugin` contract.
 */

export const ATS_SOUND_STOP = -10000;
export const ATS_SOUND_PLAY = 1;
export const ATS_SOUND_PLAYLOOPING = 0;
export const ATS_SOUND_CONTINUE = 2;

export const ATS_CONSTANTSPEED_CONTINUE = 0;
export const ATS_CONSTANTSPEED_ENABLE = 1;
export const ATS_CONSTANTSPEED_DISABLE = 2;

export enum AtsKey {
  S = 0, // Space / ATS confirm
  A1 = 1, // Insert
  A2 = 2, // Delete
  B1 = 3, // Home (ATS reset)
  B2 = 4, // End
  C1 = 5, // PageUp
  C2 = 6, // PageDown
  D = 7, // 2
  E = 8, // 3
  F = 9, // 4
  G = 10, // 5
  H = 11, // 6
  I = 12, // 7
  J = 13, // 8
  K = 14, // 9
  L = 15, // 0
}

export interface AtsVehicleSpec {
  brakeNotches: number;
  powerNotches: number;
  atsNotch: number;
  b67Notch: number;
  cars: number;
}

export interface AtsVehicleState {
  /** Train position along route (m) */
  location: number;
  /** Train speed (km/h) */
  speed: number;
  /** Current simulation time in milliseconds since midnight */
  timeMs: number;
  /** Brake cylinder pressure (kPa) */
  bcPressure: number;
  /** Main reservoir pressure (kPa) */
  mrPressure: number;
  /** Equalizing reservoir pressure (kPa) */
  erPressure: number;
  /** Brake pipe pressure (kPa) */
  bpPressure: number;
  /** Straight air pipe pressure (kPa) */
  sapPressure: number;
  /** Motor current (A) */
  current: number;
}

export interface AtsHandles {
  brake: number;
  power: number;
  reverser: number;
  constantSpeed: number;
}

export interface AtsBeaconData {
  type: number;
  /** Aspect of the monitored section */
  signal: number;
  /** Distance from train to the monitored section boundary (m) */
  distance: number;
  /** Optional integer payload (`SendData`) */
  optional: number;
}

export type SafetyMode = 'ATC' | 'ATS-P' | 'ATS-SN';

export type SafetyIntervention = 'none' | 'alarm' | 'service' | 'emergency';

export interface SafetyHudSnapshot {
  mode: SafetyMode;
  signalAspect: number;
  signalLabel: string;
  /** Active speed limit from signal/ATC or route speed limit (km/h), or null if unrestricted */
  speedLimitKmh: number | null;
  /** ATS-P pattern speed if active (km/h) */
  patternSpeedKmh: number | null;
  intervention: SafetyIntervention;
  alarmActive: boolean;
  statusText: string;
}

export interface ISafetyPlugin {
  load(spec: AtsVehicleSpec): void;
  setVehicleSpec(spec: AtsVehicleSpec): void;
  initialize(brake: number): void;
  elapse(state: AtsVehicleState, panel: Int32Array, sound: Int32Array): AtsHandles;
  setPower(notch: number): void;
  setBrake(notch: number): void;
  setReverser(pos: number): void;
  keyDown(key: AtsKey): void;
  keyUp(key: AtsKey): void;
  hornBlow(hornType: number): void;
  doorOpen(): void;
  doorClose(): void;
  setSignal(signal: number): void;
  setBeaconData(beacon: AtsBeaconData): void;
  getHudState(): SafetyHudSnapshot;
}
