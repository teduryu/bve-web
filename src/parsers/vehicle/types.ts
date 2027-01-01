import type { BveFileHeader } from '../map/types.ts';

export type BrakeControlType = 'ecb' | 'smee' | 'cl';

export interface BcServoParameters {
  /** BC pressure rise rate limit in Pa/s */
  rateUpPaPerSec: number;
  /** BC pressure fall rate limit in Pa/s */
  rateDownPaPerSec: number;
  /** Additional servo valve response delay (s) */
  delaySec: number;
}

export interface AirSupplementParameters {
  /** Air supplement pressure rise rate limit in Pa/s */
  rateUpPaPerSec: number;
  /** Air supplement pressure fall rate limit in Pa/s */
  rateDownPaPerSec: number;
  /** Air supplement blending response delay (s) */
  delaySec: number;
}

export interface PneumaticPipeParameters {
  /** Nominal equalizing reservoir (ER) pressure in Pa (default 490000 = 490 kPa) */
  erNormalPa: number;
  /** Nominal brake pipe (BP) pressure in Pa (default 490000 = 490 kPa) */
  bpNormalPa: number;
  erRateUpPaPerSec: number;
  erRateDownPaPerSec: number;
  bpRateUpPaPerSec: number;
  bpRateDownPaPerSec: number;
  sapRateUpPaPerSec: number;
  sapRateDownPaPerSec: number;
  /** Automatic air brake BC/BP reduction amplification ratio (default 2.5) */
  brakeCylinderRatio: number;
  /** Main reservoir compressor charge rate in Pa/s */
  compressorRatePaPerSec: number;
}

export interface VehicleDynamicsParameters {
  /** Motorcar rotary inertia multiplier (e.g. 1.10) */
  motorcarInertia: number;
  /** Trailer rotary inertia multiplier (e.g. 1.05) */
  trailerInertia: number;
  /** Davis rolling resistance constant term A in N/ton (default 13.0) */
  resistanceA: number;
  /** Davis rolling resistance linear speed term B in N/(ton * km/h) (default 0.22) */
  resistanceB: number;
  /** Optional Davis aerodynamic resistance term C in N/(km/h)^2; null uses train-length formula */
  resistanceC: number | null;
  /** Curve resistance multiplier (default 0.6 -> 600 / R permille) */
  curveResistanceFactor: number;
}

export interface VehicleControlParameters {
  /** Traction notch-up response delay (s) */
  powerDelayUpSec: number;
  /** Traction notch-down response delay (s) */
  powerDelayDownSec: number;
  /** Service brake notch-up response delay (s) */
  brakeDelayUpSec: number;
  /** Service brake notch-down response delay (s) */
  brakeDelayDownSec: number;
  /** Optional longitudinal jerk limit (m/s^3); null disables jerk limiting */
  jerkLimitMs3: number | null;
  /** Whether the vehicle equips ConstantSpeedControl (定速制御) */
  hasConstantSpeedControl: boolean;
  /** Minimum speed (km/h) to engage constant speed control */
  constantSpeedMinKmh: number;
  /** Whether the vehicle equips HoldingBrake (抑速ブレーキ) */
  hasHoldingBrake: boolean;
  /** Holding brake nominal deceleration (m/s^2) */
  holdingBrakeDecelMs2: number;
  /** Torque reduction factor during wheel-slip re-adhesion (0.2..0.95) */
  reAdhesionFactor: number;
}

export interface VehicleParameters {
  firstCar: 'M' | 'T';
  loadCompensating: boolean;
  /** True when defined under `[OneLeverCab]`, false when `[Cab]` */
  isOneLeverCab: boolean;
  /** Brake control system: electric command ('ecb'), straight-air + auto ('smee'), or automatic air ('cl') */
  brakeControlType: BrakeControlType;
  /** Number of power notches (e.g. 4 for P1..P4) */
  powerNotchCount: number;
  /** Number of service brake notches (e.g. 7 for B1..B7; EB is brakeNotchCount + 1) */
  brakeNotchCount: number;
  atsCancelNotch: number;
  reverserLabels: [string, string, string];
  powerLabels: string[];
  brakeLabels: string[];
  motorcarWeightKg: number;
  motorcarCount: number;
  trailerWeightKg: number;
  trailerCount: number;
  carLengthM: number;
  /** Maximum service brake cylinder pressure in Pa (e.g. 290000) */
  maxBcPressurePa: number;
  /** Relative BC pressure ratios for [0, B1, ..., Bn, EB] */
  bcPressureRates: number[];
  compressorUpperPa: number;
  compressorLowerPa: number;
  brakePriority: boolean;
  /** MainCircuit lever delay before traction ramps (s) */
  powerLeverDelaySec: number;
  /** ECB lever delay before BC pressure responds (s) */
  brakeLeverDelaySec: number;
  /** Minimum speed (km/h) for regenerative braking */
  regenerationLimitKmh: number;
  /** Door closing duration (s) */
  doorCloseTimeSec: number;
  /** Cab camera viewpoint offset in meters relative to railhead centerline */
  viewPoint: { x: number; y: number; z: number };
  /** [BcServo] brake cylinder servo valve dynamics */
  bcServo: BcServoParameters;
  /** [AirSupplement] electro-pneumatic air supplement dynamics */
  airSupplement: AirSupplementParameters;
  /** ER / BP / SAP pneumatic pipe parameters */
  pneumatic: PneumaticPipeParameters;
  /** Rotary inertia and Davis running/curve resistance parameters */
  dynamics: VehicleDynamicsParameters;
  /** Asymmetric lever delays, jerk limit, constant-speed/holding brake, and re-adhesion */
  control: VehicleControlParameters;
}

export interface ForceCurveRow {
  speedKmh: number;
  /** Force in Newtons (or Current in Amperes) per motorcar for each notch (index 0 = notch 1) */
  forcesN: number[];
}

export interface CurrentCircuitCurves {
  a?: ForceCurveRow[];
  b?: ForceCurveRow[];
  c?: ForceCurveRow[];
}

export interface PerformanceParamsRow {
  speedKmh: number;
  values: Record<string, number>;
}

export interface PerformanceParamsTable {
  rows: PerformanceParamsRow[];
  scalars: Record<string, number>;
}

export interface PerformanceTable {
  powerForce: ForceCurveRow[];
  brakeForce: ForceCurveRow[];
  powerCurrent: ForceCurveRow[];
  brakeCurrent: ForceCurveRow[];
  powerForceMax?: ForceCurveRow[];
  brakeForceMax?: ForceCurveRow[];
  powerCurrentMax?: ForceCurveRow[];
  brakeCurrentMax?: ForceCurveRow[];
  powerCurrent0?: ForceCurveRow[];
  brakeCurrent0?: ForceCurveRow[];
  powerCurrentCircuits?: CurrentCircuitCurves;
  brakeCurrentCircuits?: CurrentCircuitCurves;
  params?: PerformanceParamsTable | null;
  powerParams?: PerformanceParamsTable | null;
  brakeParams?: PerformanceParamsTable | null;
}

export interface PanelBaseConfig {
  resolution: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
  centerX: number;
  centerY: number;
  originX: number;
  originY: number;
  perspective: number;
  daytimeImage: string | null;
  nighttimeImage: string | null;
  transparentColor: string | null;
}

export interface PanelPilotLamp {
  kind: 'pilot_lamp';
  subject: string;
  x: number;
  y: number;
  daytimeImage: string | null;
  nighttimeImage: string | null;
  transparentColor: string | null;
  layer: number;
}

export interface PanelNeedle {
  kind: 'needle';
  subject: string;
  x: number;
  y: number;
  originX: number | null;
  originY: number | null;
  radius: number;
  initialAngleDeg: number;
  lastAngleDeg: number;
  minimum: number;
  maximum: number;
  naturalFreq: number;
  dampingRatio: number;
  /** Clamp needle against `initialAngleDeg`/`lastAngleDeg` stop pins */
  stopPin: boolean;
  /** Clamp needle against `initialAngleDeg` backstop */
  backstop: boolean;
  /** Optional perspective tilt angle in degrees */
  tiltDeg: number;
  color: string;
  daytimeImage: string | null;
  nighttimeImage: string | null;
  transparentColor: string | null;
  layer: number;
}

export interface PanelDigitalNumber {
  kind: 'digital_number';
  subject: string;
  x: number;
  y: number;
  interval: number;
  daytimeImage: string | null;
  nighttimeImage: string | null;
  transparentColor: string | null;
  layer: number;
}

export interface PanelDigitalGauge {
  kind: 'digital_gauge';
  subject: string;
  x: number;
  y: number;
  radius: number;
  initialAngleDeg: number;
  lastAngleDeg: number;
  minimum: number;
  maximum: number;
  step: number;
  color: string;
  layer: number;
}

export interface PanelTimetable {
  kind: 'timetable';
  x: number;
  y: number;
  width: number;
  height: number;
  daytimeImage: string | null;
  nighttimeImage: string | null;
  transparentColor: string | null;
  layer: number;
}

export type PanelElement =
  | PanelPilotLamp
  | PanelNeedle
  | PanelDigitalNumber
  | PanelDigitalGauge
  | PanelTimetable;

export interface PanelConfig {
  header?: BveFileHeader | null;
  base: PanelBaseConfig;
  elements: PanelElement[];
}

export interface VehicleSoundConfig {
  motor: Map<number, string>;
  run: Map<number, string>;
  flange: Map<number, string>;
  switch: Map<number, string>;
  ats: Map<number, string>;
  horn: {
    primary?: string;
    primaryLoop?: string;
    primaryRelease?: string;
    secondary?: string;
    secondaryLoop?: string;
    secondaryRelease?: string;
    music?: string;
  };
  brake: {
    bcReleaseHigh?: string;
    bcRelease?: string;
    bcReleaseFull?: string;
    emergency?: string;
  };
  brakeHandle: { min?: string; release?: string; apply?: string; max?: string };
  masterController: { min?: string; down?: string; up?: string; max?: string };
  reverser: { on?: string; off?: string };
  compressor: { attack?: string; loop?: string; release?: string };
  door: { openLeft?: string; openRight?: string; closeLeft?: string; closeRight?: string };
  others: { noise?: string; shoe?: string };
  airSpring: { airHigh?: string; airLow?: string };
  breaker: { on?: string; off?: string };
}

export interface MotorNoiseChannelPoint {
  speedKmh: number;
  value: number;
}

export interface MotorNoiseTable {
  channels: Map<number, MotorNoiseChannelPoint[]>;
}

export interface MotorNoiseConfig {
  powerVolume: MotorNoiseTable | null;
  powerFrequency: MotorNoiseTable | null;
  brakeVolume: MotorNoiseTable | null;
  brakeFrequency: MotorNoiseTable | null;
}

export interface LoadedVehicleSpec {
  vehiclePath: string;
  parameters: VehicleParameters;
  performance: PerformanceTable;
  panel: PanelConfig | null;
  sound: VehicleSoundConfig | null;
  motorNoise: MotorNoiseConfig | null;
  warnings: string[];
}
