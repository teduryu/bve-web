export interface BveFileHeader {
  kind: string;
  version: string;
  encoding: string | null;
  raw: string;
}

export interface StructureListEntry {
  key: string;
  /** Resolved VFS path to the .x file */
  filePath: string;
}

export interface StationListEntry {
  key: string;
  name: string;
  /** Arrival time in seconds since midnight, or null if unspecified / pass-through */
  arrivalTimeSec: number | null;
  /** True when arrivalTime column is "p" (pass-through station) */
  isPass: boolean;
  /** Departure time in seconds since midnight, or null if unspecified */
  departureTimeSec: number | null;
  /** Minimum dwell time in seconds */
  stoppageTimeSec: number;
  /** Default/initial clock time in seconds since midnight, if provided */
  defaultTimeSec: number | null;
  /** BVE signalFlag (0 = normal, 1 = hold departure while departure signal is red) */
  signalFlag: number;
  /** Minimum alighting time in seconds (Station List col 7) */
  alightingTimeSec: number;
  /** Passenger boarding factor (Station List col 8, typically 0..1+) */
  passengers: number;
  /** Optional route sound key played on arrival */
  arrivalSoundKey: string | null;
  /** Optional route sound key played before departure */
  departureSoundKey: string | null;
  /** Probability [0..1] of door reopening before departure (Station List col 11) */
  doorReopenProb: number;
  /** Probability [0..1] of passenger/object stuck in door delay (Station List col 12) */
  stuckInDoorProb: number;
}

export interface CurveEvent {
  distance: number;
  kind: 'begin_transition' | 'begin' | 'end' | 'interpolate' | 'change' | 'legacy';
  radius: number;
  cant: number;
}

export interface GradientEvent {
  distance: number;
  kind: 'begin_transition' | 'begin' | 'end' | 'interpolate' | 'legacy';
  /** Gradient in permille (e.g. 10 = 10‰ = 1%) */
  gradient: number;
}

export interface TrackOffsetEvent {
  distance: number;
  trackKey: string;
  axis: 'x' | 'y' | 'cant' | 'position';
  x?: number;
  y?: number;
  cant?: number;
  /** Optional curve radius (m) for `Track[].X/Y.Interpolate(v, radius)` or `Track.Position` */
  radius?: number;
  /** Optional vertical curve radius (m) for `Track[].Position(x, y, radiusX, radiusY)` */
  radiusY?: number;
}

export interface StructurePlacement {
  distance: number;
  structureKey: string;
  trackKey: string;
  x: number;
  y: number;
  z: number;
  /** Pitch in degrees */
  rx: number;
  /** Yaw in degrees */
  ry: number;
  /** Roll in degrees */
  rz: number;
  /** Tilt mode (0=always horizontal, 1=follow gradient, 2=follow cant, 3=follow both) */
  tilt: number;
  span: number;
  /** Optional second track key for `Structure.PutBetween(trackKey1, trackKey2, flag)` */
  putBetweenTrackKey2?: string;
  /** Optional flag for `Structure.PutBetween` (0=X/Y, 1=X only) */
  putBetweenFlag?: number;
}

export interface RepeaterDefinition {
  key: string;
  startDistance: number;
  endDistance: number | null;
  trackKey: string;
  x: number;
  y: number;
  z: number;
  rx: number;
  ry: number;
  rz: number;
  tilt: number;
  span: number;
  interval: number;
  structureKeys: string[];
}

export interface StationStop {
  distance: number;
  stationKey: string;
  name: string;
  /** Door side: -1 = left, 1 = right, 0 = none */
  doorSide: number;
  /** Stop position tolerance lower bound (m, typically negative e.g. -4) */
  marginMin: number;
  /** Stop position tolerance upper bound (m, typically positive e.g. +4) */
  marginMax: number;
  /** True if pass-through station */
  isPass: boolean;
  arrivalTimeSec: number | null;
  departureTimeSec: number | null;
  stoppageTimeSec: number;
  defaultTimeSec: number | null;
  /** BVE signalFlag (1 = hold departure on red departure signal) */
  signalFlag?: number;
  /** Minimum alighting time in seconds */
  alightingTimeSec?: number;
  /** Passenger boarding factor */
  passengers?: number;
  arrivalSoundKey: string | null;
  departureSoundKey: string | null;
  /** Probability [0..1] of door reopening before departure */
  doorReopenProb?: number;
  /** Probability [0..1] of stuck-in-door delay before departure */
  stuckInDoorProb?: number;
}

export interface SectionEvent {
  distance: number;
  /** Signal aspect codes indexed by blocks-ahead-occupied count (0 = occupied, last = clear) */
  aspects: number[];
}

export interface BeaconEvent {
  distance: number;
  /** BVE beacon type (0=ATS-SN approach, 1=ATS-SN immediate, 3+=ATC/custom) */
  type: number;
  /** Relative section index monitored by this beacon */
  sectionIndex: number;
  /** Optional integer payload (`SendData`) */
  optional: number;
}

export interface PreTrainPassEvent {
  distance: number;
  /** Passage time of the preceding train in seconds since midnight */
  timeSec: number;
}

export interface SpeedLimitEvent {
  distance: number;
  /** Speed limit in km/h, or null for `SpeedLimit.End()` */
  limitKmh: number | null;
}

export interface FogEvent {
  distance: number;
  /** `'exp'` for `Fog.Interpolate` (exponential density) or `'linear'` for `Legacy.Fog` (start/end) */
  kind: 'exp' | 'linear';
  density: number;
  /** Linear fog start distance in meters (`Legacy.Fog`) */
  start?: number;
  /** Linear fog end distance in meters (`Legacy.Fog`) */
  end?: number;
  r: number;
  g: number;
  b: number;
}

export interface LightColorEvent {
  distance: number;
  r: number;
  g: number;
  b: number;
}

export interface LightDirectionEvent {
  distance: number;
  /** Elevation angle in radians */
  pitch: number;
  /** Azimuth angle in radians */
  yaw: number;
}

export interface LightState {
  ambient: [number, number, number];
  diffuse: [number, number, number];
  direction: [number, number];
}

export interface CabIlluminanceEvent {
  distance: number;
  /** Cab brightness ratio (0 = dark/night, 1 = daylight) */
  value: number;
  /** True for `CabIlluminance.Interpolate`, false for `CabIlluminance.Set` */
  interpolate: boolean;
}

export interface JointNoiseEvent {
  distance: number;
  /** Index into vehicle `sound.txt` `[Switch]` section */
  index: number;
}

export interface AdhesionEvent {
  distance: number;
  a: number;
  b: number;
  c: number;
}

export interface IrregularityEvent {
  distance: number;
  x: number;
  y: number;
  r: number;
  lx: number;
  ly: number;
  lr: number;
}

export interface AiTrainCar {
  structureKey: string;
  /** Offset along track from train head (m, typically negative e.g. -17, -37, ...) */
  distance: number;
  z: number;
  span: number;
}

export interface AiTrainStop {
  distance: number;
  decelKmhPerSec: number;
  stopDurationSec: number;
  accelKmhPerSec: number;
  maxSpeedKmh: number;
}

export interface AiTrainSound3D {
  soundKey: string;
  /** Offset along track from train head (m) */
  distance: number;
  x: number;
  y: number;
}

export interface AiTrainDefinition {
  key: string;
  filePath: string;
  trackKey: string;
  direction: 1 | -1;
  enableTimeSec: number | null;
  cars: AiTrainCar[];
  sounds3D?: AiTrainSound3D[];
  stops: AiTrainStop[];
}

export interface SignalAspectListEntry {
  key: string;
  /** Aspect index -> structure key (or fallback default key) */
  aspectStructureKeys: Map<number, string>;
}

export interface SignalObjectPlacement {
  distance: number;
  signalKey: string;
  sectionOffset: number;
  trackKey: string;
  x: number;
  y: number;
  z: number;
  rx: number;
  ry: number;
  rz: number;
  tilt: number;
  span: number;
}

export interface ParsedRouteMap {
  entryPath: string;
  header: BveFileHeader | null;
  scannedFiles: string[];
  minDistance: number;
  maxDistance: number;
  gauge: number;
  structures: Map<string, StructureListEntry>;
  stationsByKey: Map<string, StationListEntry>;
  stationStops: StationStop[];
  curves: CurveEvent[];
  gradients: GradientEvent[];
  trackOffsets: TrackOffsetEvent[];
  placements: StructurePlacement[];
  repeaters: RepeaterDefinition[];
  fogs: FogEvent[];
  light: LightState;
  lightAmbients: LightColorEvent[];
  lightDiffuses: LightColorEvent[];
  lightDirections: LightDirectionEvent[];
  backgrounds: Array<{ distance: number; structureKey: string }>;
  cabIlluminances: CabIlluminanceEvent[];
  jointNoises: JointNoiseEvent[];
  adhesions: AdhesionEvent[];
  irregularities: IrregularityEvent[];
  sounds: Map<string, string>;
  sounds3D: Map<string, string>;
  /** Reference distance (m) from 3rd column of `Sound3D.Load` list (`A-06`) */
  sounds3DRefDistances: Map<string, number>;
  soundTriggers: RouteSoundTrigger[];
  sound3DPlacements: RouteSound3DPlacement[];
  rollingNoiseChanges: Array<{ distance: number; index: number }>;
  flangeNoiseChanges: Array<{ distance: number; index: number }>;
  /** Signal aspect index -> speed limit (km/h) from `Signal.SpeedLimit(...)` */
  signalSpeedLimits: Map<number, number>;
  sections: SectionEvent[];
  beacons: BeaconEvent[];
  preTrainPasses: PreTrainPassEvent[];
  speedLimits: SpeedLimitEvent[];
  aiTrains: AiTrainDefinition[];
  signalDefinitions: Map<string, SignalAspectListEntry>;
  signalPlacements: SignalObjectPlacement[];
  putBetweenCount: number;
  skippedPutBetweenCount: number;
  warnings: string[];
}

export interface RouteSoundTrigger {
  distance: number;
  soundKey: string;
}

export interface RouteSound3DPlacement {
  distance: number;
  soundKey: string;
  x: number;
  y: number;
}
