export interface VehicleParameters {
  firstCar: 'M' | 'T';
  loadCompensating: boolean;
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
  /** Cab camera viewpoint offset in meters relative to railhead centerline */
  viewPoint: { x: number; y: number; z: number };
}

export interface ForceCurveRow {
  speedKmh: number;
  /** Force in Newtons per motorcar for each notch (index 0 = notch 1) */
  forcesN: number[];
}

export interface PerformanceTable {
  powerForce: ForceCurveRow[];
  brakeForce: ForceCurveRow[];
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

export type PanelElement =
  | PanelPilotLamp
  | PanelNeedle
  | PanelDigitalNumber
  | PanelDigitalGauge;

export interface PanelConfig {
  base: PanelBaseConfig;
  elements: PanelElement[];
}

export interface LoadedVehicleSpec {
  vehiclePath: string;
  parameters: VehicleParameters;
  performance: PerformanceTable;
  panel: PanelConfig | null;
  warnings: string[];
}
