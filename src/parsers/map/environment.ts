import type {
  AdhesionEvent,
  CabIlluminanceEvent,
  FogEvent,
  IrregularityEvent,
  LightColorEvent,
  LightDirectionEvent,
  LightState,
  ParsedRouteMap,
} from './types.ts';

export interface SampledFog {
  kind: 'exp' | 'linear';
  density: number;
  start: number;
  end: number;
  r: number;
  g: number;
  b: number;
}

const DEFAULT_FOG: SampledFog = {
  kind: 'exp',
  density: 0.0007,
  start: 0,
  end: 30000,
  r: 159 / 255,
  g: 194 / 255,
  b: 230 / 255,
};

const DEFAULT_AMBIENT: [number, number, number] = [0.55, 0.55, 0.6];
const DEFAULT_DIFFUSE: [number, number, number] = [0.95, 0.95, 0.9];
const DEFAULT_DIRECTION: [number, number] = [0.5236, 0.7854];

/**
 * Returns the index of the last item with `item.distance <= distance`, or `-1` if all items are ahead.
 * Assumes `items` is sorted in ascending order of `distance`.
 */
function findLastIndexAtOrBefore<T extends { distance: number }>(
  items: readonly T[],
  distance: number,
): number {
  let lo = 0;
  let hi = items.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid]!.distance <= distance) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * Converts BVE `Light.Direction(pitch, yaw)` (radians; pitch = elevation, yaw = azimuth in LH coords)
 * into a Three.js right-handed directional light position vector at distance `radius`.
 */
export function lightDirectionToThreePosition(
  pitch: number,
  yaw: number,
  radius = 100,
): [number, number, number] {
  const cosP = Math.cos(pitch);
  const x = cosP * Math.sin(yaw) * radius;
  const y = Math.sin(pitch) * radius;
  const z = -cosP * Math.cos(yaw) * radius;
  return [x, y, z];
}

/**
 * Pure distance-indexed evaluator for BVE route environment events:
 * `Background.Change`, `Fog.Interpolate` / `Legacy.Fog`, `Light.*`,
 * `CabIlluminance.Set` / `Interpolate`, `Adhesion.Change`, and `Irregularity.Change`.
 */
export class RouteEnvironmentSampler {
  private readonly backgrounds: ReadonlyArray<{ distance: number; structureKey: string }>;
  private readonly fogs: readonly FogEvent[];
  private readonly lightAmbients: readonly LightColorEvent[];
  private readonly lightDiffuses: readonly LightColorEvent[];
  private readonly lightDirections: readonly LightDirectionEvent[];
  private readonly fallbackLight: LightState;
  private readonly cabIlluminances: readonly CabIlluminanceEvent[];
  private readonly adhesions: readonly AdhesionEvent[];
  private readonly irregularities: readonly IrregularityEvent[];

  constructor(map: ParsedRouteMap) {
    this.backgrounds = map.backgrounds;
    this.fogs = map.fogs;
    this.lightAmbients = map.lightAmbients;
    this.lightDiffuses = map.lightDiffuses;
    this.lightDirections = map.lightDirections;
    this.fallbackLight = map.light;
    this.cabIlluminances = map.cabIlluminances;
    this.adhesions = map.adhesions;
    this.irregularities = map.irregularities;
  }

  sampleBackground(distance: number): string | null {
    if (this.backgrounds.length === 0) return null;
    const idx = findLastIndexAtOrBefore(this.backgrounds, distance);
    return (idx >= 0 ? this.backgrounds[idx] : this.backgrounds[0])!.structureKey;
  }

  sampleFog(distance: number): SampledFog {
    if (this.fogs.length === 0) return { ...DEFAULT_FOG };
    const idx = findLastIndexAtOrBefore(this.fogs, distance);
    if (idx < 0) {
      const first = this.fogs[0]!;
      return {
        kind: first.kind,
        density: first.density,
        start: first.start ?? 0,
        end: first.end ?? 600,
        r: first.r,
        g: first.g,
        b: first.b,
      };
    }
    const cur = this.fogs[idx]!;
    const next = this.fogs[idx + 1];

    // Linearly interpolate between consecutive `Fog.Interpolate` ('exp') events
    if (cur.kind === 'exp' && next && next.kind === 'exp' && next.distance > cur.distance) {
      const t = Math.max(0, Math.min(1, (distance - cur.distance) / (next.distance - cur.distance)));
      return {
        kind: 'exp',
        density: cur.density + (next.density - cur.density) * t,
        start: 0,
        end: 30000,
        r: cur.r + (next.r - cur.r) * t,
        g: cur.g + (next.g - cur.g) * t,
        b: cur.b + (next.b - cur.b) * t,
      };
    }

    return {
      kind: cur.kind,
      density: cur.density,
      start: cur.start ?? 0,
      end: cur.end ?? 600,
      r: cur.r,
      g: cur.g,
      b: cur.b,
    };
  }

  sampleLight(distance: number): LightState {
    let ambient: [number, number, number] = this.fallbackLight?.ambient ?? DEFAULT_AMBIENT;
    if (this.lightAmbients.length > 0) {
      const idx = findLastIndexAtOrBefore(this.lightAmbients, distance);
      const ev = (idx >= 0 ? this.lightAmbients[idx] : this.lightAmbients[0])!;
      ambient = [ev.r, ev.g, ev.b];
    }

    let diffuse: [number, number, number] = this.fallbackLight?.diffuse ?? DEFAULT_DIFFUSE;
    if (this.lightDiffuses.length > 0) {
      const idx = findLastIndexAtOrBefore(this.lightDiffuses, distance);
      const ev = (idx >= 0 ? this.lightDiffuses[idx] : this.lightDiffuses[0])!;
      diffuse = [ev.r, ev.g, ev.b];
    }

    let direction: [number, number] = this.fallbackLight?.direction ?? DEFAULT_DIRECTION;
    if (this.lightDirections.length > 0) {
      const idx = findLastIndexAtOrBefore(this.lightDirections, distance);
      const ev = (idx >= 0 ? this.lightDirections[idx] : this.lightDirections[0])!;
      direction = [ev.pitch, ev.yaw];
    }

    return { ambient, diffuse, direction };
  }

  sampleCabIlluminance(distance: number): number {
    if (this.cabIlluminances.length === 0) return 1.0;
    const idx = findLastIndexAtOrBefore(this.cabIlluminances, distance);
    if (idx < 0) {
      return Math.max(0, Math.min(1, this.cabIlluminances[0]!.value));
    }
    const cur = this.cabIlluminances[idx]!;
    const next = this.cabIlluminances[idx + 1];

    if (next && next.interpolate && next.distance > cur.distance) {
      const t = Math.max(0, Math.min(1, (distance - cur.distance) / (next.distance - cur.distance)));
      return Math.max(0, Math.min(1, cur.value + (next.value - cur.value) * t));
    }
    return Math.max(0, Math.min(1, cur.value));
  }

  sampleAdhesion(distance: number): AdhesionEvent | null {
    if (this.adhesions.length === 0) return null;
    const idx = findLastIndexAtOrBefore(this.adhesions, distance);
    return (idx >= 0 ? this.adhesions[idx] : this.adhesions[0])!;
  }

  sampleIrregularity(distance: number): IrregularityEvent | null {
    if (this.irregularities.length === 0) return null;
    const idx = findLastIndexAtOrBefore(this.irregularities, distance);
    return (idx >= 0 ? this.irregularities[idx] : this.irregularities[0])!;
  }
}
