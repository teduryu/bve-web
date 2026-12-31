export interface StructureListEntry {
  key: string;
  /** Resolved VFS path to the .x file */
  filePath: string;
}

export interface StationListEntry {
  key: string;
  name: string;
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
}

export interface FogEvent {
  distance: number;
  density: number;
  r: number;
  g: number;
  b: number;
}

export interface LightState {
  ambient: [number, number, number];
  diffuse: [number, number, number];
  direction: [number, number];
}

export interface ParsedRouteMap {
  entryPath: string;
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
  backgrounds: Array<{ distance: number; structureKey: string }>;
  sounds: Map<string, string>;
  sounds3D: Map<string, string>;
  soundTriggers: RouteSoundTrigger[];
  sound3DPlacements: RouteSound3DPlacement[];
  rollingNoiseChanges: Array<{ distance: number; index: number }>;
  flangeNoiseChanges: Array<{ distance: number; index: number }>;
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
