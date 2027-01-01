import type {
  CurveEvent,
  GradientEvent,
  ParsedRouteMap,
  TrackOffsetEvent,
} from '../parsers/map/index.ts';

export interface TrackPose {
  /** Distance along own track (m) */
  s: number;
  /** World X in BVE left-handed coords (+X right) */
  x: number;
  /** World Y in BVE left-handed coords (+Y up) */
  y: number;
  /** World Z in BVE left-handed coords (+Z forward) */
  z: number;
  /** Heading in radians (0 = +Z, +PI/2 = +X) */
  yaw: number;
  /** Slope angle in radians (positive = uphill) */
  pitch: number;
  /** Cant roll angle in radians */
  roll: number;
  /** Instantaneous curvature 1/R (1/m) */
  curvature: number;
  /** Instantaneous gradient (permille) */
  gradientPermille: number;
  /** Instantaneous cant (m) */
  cant: number;
}

interface LinearSegment {
  d0: number;
  d1: number;
  v0: number;
  v1: number;
}

interface TrackAxisCurve {
  points: Array<{ d: number; v: number; radius?: number }>;
}

function buildCurvatureAndCantSegments(events: CurveEvent[]): {
  curvature: LinearSegment[];
  cant: LinearSegment[];
} {
  const curvature: LinearSegment[] = [];
  const cant: LinearSegment[] = [];
  if (events.length === 0) return { curvature, cant };

  let curK = 0;
  let curC = 0;
  let inTransition = false;
  let transStartD = events[0]!.distance;
  let transStartK = 0;
  let transStartC = 0;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    const prevD = i > 0 ? events[i - 1]!.distance : ev.distance;

    if (ev.kind === 'begin_transition') {
      if (ev.distance > prevD && !inTransition) {
        curvature.push({ d0: prevD, d1: ev.distance, v0: curK, v1: curK });
        cant.push({ d0: prevD, d1: ev.distance, v0: curC, v1: curC });
      }
      inTransition = true;
      transStartD = ev.distance;
      transStartK = curK;
      transStartC = curC;
      continue;
    }

    const nextK = ev.kind === 'end' || ev.radius === 0 ? 0 : 1 / ev.radius;
    const nextC = ev.kind === 'end' ? 0 : ev.cant;

    if (inTransition || ev.kind === 'interpolate') {
      const startD = inTransition ? transStartD : prevD;
      const startK = inTransition ? transStartK : curK;
      const startC = inTransition ? transStartC : curC;
      if (ev.distance > startD) {
        curvature.push({ d0: startD, d1: ev.distance, v0: startK, v1: nextK });
        cant.push({ d0: startD, d1: ev.distance, v0: startC, v1: nextC });
      }
      inTransition = false;
    } else if (ev.distance > prevD) {
      curvature.push({ d0: prevD, d1: ev.distance, v0: curK, v1: curK });
      cant.push({ d0: prevD, d1: ev.distance, v0: curC, v1: curC });
    }

    curK = nextK;
    curC = nextC;
  }

  // Tail constant segment
  const lastD = events[events.length - 1]!.distance;
  curvature.push({ d0: lastD, d1: Infinity, v0: curK, v1: curK });
  cant.push({ d0: lastD, d1: Infinity, v0: curC, v1: curC });

  return { curvature, cant };
}

function buildGradientSegments(events: GradientEvent[]): LinearSegment[] {
  const segs: LinearSegment[] = [];
  if (events.length === 0) return segs;

  let curG = 0;
  let inTransition = false;
  let transStartD = events[0]!.distance;
  let transStartG = 0;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    const prevD = i > 0 ? events[i - 1]!.distance : ev.distance;

    if (ev.kind === 'begin_transition') {
      if (ev.distance > prevD && !inTransition) {
        segs.push({ d0: prevD, d1: ev.distance, v0: curG, v1: curG });
      }
      inTransition = true;
      transStartD = ev.distance;
      transStartG = curG;
      continue;
    }

    const nextG = ev.kind === 'end' ? 0 : ev.gradient;

    if (inTransition || ev.kind === 'interpolate') {
      const startD = inTransition ? transStartD : prevD;
      const startG = inTransition ? transStartG : curG;
      if (ev.distance > startD) {
        segs.push({ d0: startD, d1: ev.distance, v0: startG, v1: nextG });
      }
      inTransition = false;
    } else if (ev.distance > prevD) {
      segs.push({ d0: prevD, d1: ev.distance, v0: curG, v1: curG });
    }

    curG = nextG;
  }

  const lastD = events[events.length - 1]!.distance;
  segs.push({ d0: lastD, d1: Infinity, v0: curG, v1: curG });
  return segs;
}

function sampleSegments(segs: LinearSegment[], d: number): number {
  if (segs.length === 0) return 0;
  if (d < segs[0]!.d0) return 0;

  // Deterministic right-continuous binary search: prefer the rightmost segment with d0 <= d
  let lo = 0;
  let hi = segs.length - 1;
  let match = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid]!.d0 <= d) {
      match = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (match < 0) return 0;
  const seg = segs[match]!;
  if (!Number.isFinite(seg.d1) || seg.d1 <= seg.d0) return seg.v0;
  if (d >= seg.d1) return seg.v1;
  const t = (d - seg.d0) / (seg.d1 - seg.d0);
  return seg.v0 + (seg.v1 - seg.v0) * t;
}

function sampleAxisCurve(curve: TrackAxisCurve | undefined, d: number): number {
  if (!curve || curve.points.length === 0) return 0;
  const pts = curve.points;
  if (d <= pts[0]!.d) return pts[0]!.v;
  if (d >= pts[pts.length - 1]!.d) return pts[pts.length - 1]!.v;

  let lo = 0;
  let hi = pts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid]!.d <= d) lo = mid + 1;
    else hi = mid - 1;
  }
  const i0 = Math.max(0, lo - 1);
  const i1 = Math.min(pts.length - 1, lo);
  const p0 = pts[i0]!;
  const p1 = pts[i1]!;
  const span = p1.d - p0.d;
  if (span <= 0) return p1.v;
  const u = d - p0.d;
  const t = u / span;
  let val = p0.v + (p1.v - p0.v) * t;
  // Circular-arc / parabolic offset when radius is specified (`d²v/ds² = 1/R`)
  if (p0.radius !== undefined && Math.abs(p0.radius) > 1) {
    val -= (u * (span - u)) / (2 * p0.radius);
  }
  return val;
}

function computeLocalDiffStep(
  xCurve: TrackAxisCurve | undefined,
  yCurve: TrackAxisCurve | undefined,
  d: number,
  curvature: number,
): number {
  let step = Math.abs(curvature) > 0.002 ? 0.25 : 1.0;
  const shrinkForCurve = (curve: TrackAxisCurve | undefined) => {
    if (!curve || curve.points.length < 2) return;
    const pts = curve.points;
    let lo = 0;
    let hi = pts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (pts[mid]!.d <= d) lo = mid + 1;
      else hi = mid - 1;
    }
    const i0 = Math.max(0, lo - 1);
    const i1 = Math.min(pts.length - 1, lo);
    const span = pts[i1]!.d - pts[i0]!.d;
    if (span > 0) {
      step = Math.min(step, span * 0.25);
    }
  };
  shrinkForCurve(xCurve);
  shrinkForCurve(yCurve);
  return Math.max(0.1, Math.min(1.0, step));
}

/**
 * Integrates BVE own track (Track 0) geometry and secondary track offsets,
 * providing fast O(log N) pose queries along the entire route.
 */
export class RouteAlignment {
  readonly minDistance: number;
  readonly maxDistance: number;
  readonly step: number;
  readonly gauge: number;

  private readonly samples: TrackPose[];
  private readonly trackX = new Map<string, TrackAxisCurve>();
  private readonly trackY = new Map<string, TrackAxisCurve>();
  private readonly trackCant = new Map<string, TrackAxisCurve>();
  readonly secondaryTrackKeys: string[];

  constructor(map: ParsedRouteMap, step = 2.0) {
    this.gauge = map.gauge;
    this.step = Math.max(0.5, step);
    this.minDistance = Math.min(0, Math.floor(map.minDistance));
    this.maxDistance = Math.max(this.minDistance + 10, Math.ceil(map.maxDistance));

    const { curvature: curvSegs, cant: cantSegs } = buildCurvatureAndCantSegments(map.curves);
    const gradSegs = buildGradientSegments(map.gradients);

    // Build secondary track offset curves
    this.indexTrackOffsets(map.trackOffsets);
    const keySet = new Set<string>([...this.trackX.keys(), ...this.trackY.keys()]);
    keySet.delete('0');
    this.secondaryTrackKeys = Array.from(keySet).sort();

    // Integrate own track forward from minDistance to maxDistance using midpoint RK2
    const samples: TrackPose[] = [];
    let x = 0;
    let y = 0;
    let z = this.minDistance;
    let yaw = 0;

    const totalSteps = Math.ceil((this.maxDistance - this.minDistance) / this.step);
    for (let i = 0; i <= totalSteps; i++) {
      const s = Math.min(this.maxDistance, this.minDistance + i * this.step);
      const k = sampleSegments(curvSegs, s);
      const c = sampleSegments(cantSegs, s);
      const gPermille = sampleSegments(gradSegs, s);
      const pitch = Math.atan(gPermille / 1000);
      const roll = Math.asin(Math.max(-1, Math.min(1, c / this.gauge)));

      samples.push({
        s,
        x,
        y,
        z,
        yaw,
        pitch,
        roll,
        curvature: k,
        gradientPermille: gPermille,
        cant: c,
      });

      if (i < totalSteps) {
        const nextS = Math.min(this.maxDistance, this.minDistance + (i + 1) * this.step);
        // Sub-step RK2 at any curvature/gradient knot strictly inside (s, nextS) to avoid straddling discontinuities
        const subStops: number[] = [s];
        for (const seg of curvSegs) {
          if (seg.d0 > s + 1e-6 && seg.d0 < nextS - 1e-6) subStops.push(seg.d0);
          if (seg.d1 > s + 1e-6 && seg.d1 < nextS - 1e-6) subStops.push(seg.d1);
        }
        for (const seg of gradSegs) {
          if (seg.d0 > s + 1e-6 && seg.d0 < nextS - 1e-6) subStops.push(seg.d0);
          if (seg.d1 > s + 1e-6 && seg.d1 < nextS - 1e-6) subStops.push(seg.d1);
        }
        subStops.push(nextS);
        if (subStops.length > 2) subStops.sort((a, b) => a - b);

        for (let j = 0; j < subStops.length - 1; j++) {
          const a = subStops[j]!;
          const b = subStops[j + 1]!;
          const ds = b - a;
          if (ds <= 1e-9) continue;
          const midS = a + ds * 0.5;
          const kMid = sampleSegments(curvSegs, midS);
          const gMid = sampleSegments(gradSegs, midS);
          const pitchMid = Math.atan(gMid / 1000);
          const yawMid = yaw + kMid * ds * 0.5;

          const cosPitch = Math.cos(pitchMid);
          x += ds * cosPitch * Math.sin(yawMid);
          y += ds * Math.sin(pitchMid);
          z += ds * cosPitch * Math.cos(yawMid);
          yaw += kMid * ds;
        }
      }
    }

    this.samples = samples;
  }

  private indexTrackOffsets(events: TrackOffsetEvent[]): void {
    const pushPoint = (
      map: Map<string, TrackAxisCurve>,
      key: string,
      d: number,
      v: number,
      radius?: number,
    ) => {
      let curve = map.get(key);
      if (!curve) {
        curve = { points: [] };
        map.set(key, curve);
      }
      const pts = curve.points;
      if (pts.length > 0 && pts[pts.length - 1]!.d === d) {
        pts[pts.length - 1]!.v = v;
        pts[pts.length - 1]!.radius = radius;
      } else {
        pts.push({ d, v, radius });
      }
    };

    for (const ev of events) {
      if (ev.axis === 'x' && ev.x !== undefined) {
        pushPoint(this.trackX, ev.trackKey, ev.distance, ev.x, ev.radius);
      } else if (ev.axis === 'y' && ev.y !== undefined) {
        pushPoint(this.trackY, ev.trackKey, ev.distance, ev.y, ev.radius);
      } else if (ev.axis === 'cant' && ev.cant !== undefined) {
        pushPoint(this.trackCant, ev.trackKey, ev.distance, ev.cant);
      } else if (ev.axis === 'position') {
        if (ev.x !== undefined) pushPoint(this.trackX, ev.trackKey, ev.distance, ev.x, ev.radius);
        if (ev.y !== undefined) pushPoint(this.trackY, ev.trackKey, ev.distance, ev.y, ev.radiusY);
      }
    }
  }

  sampleOwnPose(distance: number): TrackPose {
    const clamped = Math.max(this.minDistance, Math.min(this.maxDistance, distance));
    const idxFloat = (clamped - this.minDistance) / this.step;
    const i0 = Math.max(0, Math.min(this.samples.length - 1, Math.floor(idxFloat)));
    const i1 = Math.min(this.samples.length - 1, i0 + 1);
    const p0 = this.samples[i0]!;
    const p1 = this.samples[i1]!;
    if (i0 === i1 || p1.s === p0.s) return p0;

    const t = (clamped - p0.s) / (p1.s - p0.s);
    return {
      s: clamped,
      x: p0.x + (p1.x - p0.x) * t,
      y: p0.y + (p1.y - p0.y) * t,
      z: p0.z + (p1.z - p0.z) * t,
      yaw: p0.yaw + (p1.yaw - p0.yaw) * t,
      pitch: p0.pitch + (p1.pitch - p0.pitch) * t,
      roll: p0.roll + (p1.roll - p0.roll) * t,
      curvature: p0.curvature + (p1.curvature - p0.curvature) * t,
      gradientPermille: p0.gradientPermille + (p1.gradientPermille - p0.gradientPermille) * t,
      cant: p0.cant + (p1.cant - p0.cant) * t,
    };
  }

  sampleTrackPose(trackKey: string, distance: number): TrackPose {
    const key = trackKey.toLowerCase();
    const own = this.sampleOwnPose(distance);
    if (key === '0' || key === '') return own;

    const xCurve = this.trackX.get(key);
    const yCurve = this.trackY.get(key);
    const cCurve = this.trackCant.get(key);
    if (!xCurve && !yCurve && !cCurve) return own;

    const ox = sampleAxisCurve(xCurve, distance);
    const oy = sampleAxisCurve(yCurve, distance);
    const cant = cCurve ? sampleAxisCurve(cCurve, distance) : own.cant;

    // Right vector in BVE left-handed XZ plane: (cos(yaw), 0, -sin(yaw))
    const rightX = Math.cos(own.yaw);
    const rightZ = -Math.sin(own.yaw);

    // Estimate local heading/pitch delta using one-sided differences at curve endpoints so slope is not halved
    const dStep = computeLocalDiffStep(xCurve, yCurve, distance, own.curvature);
    const sampleAxisSlope = (curve: TrackAxisCurve | undefined): number => {
      if (!curve || curve.points.length < 2) return 0;
      const firstD = curve.points[0]!.d;
      const lastD = curve.points[curve.points.length - 1]!.d;
      if (distance <= firstD + 1e-6) {
        return (sampleAxisCurve(curve, firstD + dStep) - sampleAxisCurve(curve, firstD)) / dStep;
      }
      if (distance >= lastD - 1e-6) {
        return (sampleAxisCurve(curve, lastD) - sampleAxisCurve(curve, lastD - dStep)) / dStep;
      }
      return (sampleAxisCurve(curve, distance + dStep) - sampleAxisCurve(curve, distance - dStep)) / (2 * dStep);
    };
    const dxDs = sampleAxisSlope(xCurve);
    const dyDs = sampleAxisSlope(yCurve);
    const arcScale = Math.max(0.2, 1 - own.curvature * ox);

    return {
      ...own,
      x: own.x + rightX * ox,
      y: own.y + oy,
      z: own.z + rightZ * ox,
      yaw: own.yaw + Math.atan(dxDs / arcScale),
      pitch: own.pitch + Math.atan(dyDs / arcScale),
      roll: Math.asin(Math.max(-1, Math.min(1, cant / this.gauge))),
      cant,
    };
  }

  /**
   * Returns a TrackPose at `distance` oriented along the BVE chord from `distance` to `distance + span`.
   * Matches BVE 5/6 `Structure.Put(..., span)` and `Repeater.Begin(..., span, interval)` so 25m straight
   * rail/viaduct segments meet end-to-end without lateral stepping on curves or turnouts.
   */
  sampleTrackChordPose(trackKey: string, distance: number, span: number): TrackPose {
    const p0 = this.sampleTrackPose(trackKey, distance);
    if (!Number.isFinite(span) || span <= 1e-3) return p0;

    // Avoid clamping/skewing chords when `distance + span` extends past `maxDistance`
    if (distance + span > this.maxDistance && this.maxDistance - this.minDistance >= span) {
      const pStart = this.sampleTrackPose(trackKey, this.maxDistance - span);
      const pEnd = this.sampleTrackPose(trackKey, this.maxDistance);
      const dx = pEnd.x - pStart.x;
      const dy = pEnd.y - pStart.y;
      const dz = pEnd.z - pStart.z;
      const horiz = Math.hypot(dx, dz);
      if (horiz < 1e-5) return p0;
      return {
        ...p0,
        yaw: Math.atan2(dx, dz),
        pitch: Math.atan2(dy, horiz),
      };
    }

    const p1 = this.sampleTrackPose(trackKey, distance + span);
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const dz = p1.z - p0.z;
    const horiz = Math.hypot(dx, dz);
    if (horiz < 1e-5) return p0;

    return {
      ...p0,
      yaw: Math.atan2(dx, dz),
      pitch: Math.atan2(dy, horiz),
    };
  }

  getOwnSamples(): readonly TrackPose[] {
    return this.samples;
  }
}
