import type { AdhesionEvent, IrregularityEvent } from '../parsers/map/types.ts';

export interface CabVibrationOffset {
  /** Local lateral cab displacement (m) */
  offsetX: number;
  /** Local vertical cab displacement (m) */
  offsetY: number;
  /** Local pitch angle offset (rad; positive = nose up under acceleration) */
  pitchRad: number;
  /** Local roll angle offset (rad) */
  rollRad: number;
}

/**
 * Evaluates wheel-rail adhesion coefficient `mu(v)` from a BVE `Adhesion.Change(a, b, c)` event.
 * Supports single-arg constant `Adhesion.Change(a)` (`a <= 1, b = 0, c = 0`),
 * `a + b / (v + c)` (`a <= 1, b != 0`), and `a / (v + b) + c` (`a > 1`).
 */
export function computeAdhesionCoefficient(
  adhesion: Pick<AdhesionEvent, 'a' | 'b' | 'c'> | null | undefined,
  speedKmhAbs: number,
): number {
  if (!adhesion) return 0.28; // Dry rail default
  const v = Math.max(0, speedKmhAbs);
  const { a, b, c } = adhesion;
  let mu: number;
  if (a > 1.0) {
    mu = a / Math.max(1, v + Math.max(0, b)) + c;
  } else if (Math.abs(b) > 1e-6) {
    mu = a + b / Math.max(1, v + Math.max(0, c));
  } else {
    mu = a;
  }
  if (!Number.isFinite(mu)) return 0.28;
  return Math.max(0.02, Math.min(0.6, mu));
}

interface Spring1D {
  pos: number;
  vel: number;
}

function stepDampedSpring(
  st: Spring1D,
  target: number,
  wn: number,
  zeta: number,
  dt: number,
): void {
  if (!Number.isFinite(dt) || dt <= 0) return;
  const safeDt = Math.min(0.05, dt);
  const safeTarget = Number.isFinite(target) ? target : 0;
  // Sub-step for unconditional stability
  const steps = Math.max(1, Math.ceil(safeDt * wn * 0.5));
  const h = safeDt / steps;
  for (let i = 0; i < steps; i++) {
    const acc = -2 * zeta * wn * st.vel - wn * wn * (st.pos - safeTarget);
    st.vel += acc * h;
    st.pos += st.vel * h;
  }
}

/**
 * Deterministic spring-damper cab motion model driven by BVE `Irregularity.Change(x, y, r, lx, ly, lr)`,
 * longitudinal acceleration/braking pitch, and curve centrifugal sway.
 */
export class CabVibrationModel {
  private readonly swayX: Spring1D = { pos: 0, vel: 0 };
  private readonly bounceY: Spring1D = { pos: 0, vel: 0 };
  private readonly pitch: Spring1D = { pos: 0, vel: 0 };
  private readonly roll: Spring1D = { pos: 0, vel: 0 };

  reset(): void {
    this.swayX.pos = 0;
    this.swayX.vel = 0;
    this.bounceY.pos = 0;
    this.bounceY.vel = 0;
    this.pitch.pos = 0;
    this.pitch.vel = 0;
    this.roll.pos = 0;
    this.roll.vel = 0;
  }

  step(
    dt: number,
    distanceM: number,
    speedMs: number,
    accelMs2: number,
    curvature: number,
    irregularity: Pick<IrregularityEvent, 'x' | 'y' | 'r' | 'lx' | 'ly' | 'lr'> | null,
  ): CabVibrationOffset {
    if (!Number.isFinite(dt) || dt <= 0) {
      return this.getOffset();
    }
    const safeDt = Math.min(0.05, dt);
    const safeDistanceM = Number.isFinite(distanceM) ? distanceM : 0;
    const safeSpeedMs = Number.isFinite(speedMs) ? speedMs : 0;
    const safeAccelMs2 = Number.isFinite(accelMs2) ? accelMs2 : 0;
    const safeCurvature = Number.isFinite(curvature) ? curvature : 0;
    const absSpeed = Math.abs(safeSpeedMs);
    // Smooth speed excitation ramp: 0 at rest, 1 at >= 15 m/s (54 km/h)
    const speedFactor = Math.min(1, absSpeed / 15);

    let targetX = 0;
    let targetY = 0;
    let targetRoll = 0;

    if (irregularity && speedFactor > 1e-4) {
      const lx = Math.max(1, Number.isFinite(irregularity.lx) && irregularity.lx > 0 ? irregularity.lx : 50);
      const ly = Math.max(1, Number.isFinite(irregularity.ly) && irregularity.ly > 0 ? irregularity.ly : 50);
      const lr = Math.max(1, Number.isFinite(irregularity.lr) && irregularity.lr > 0 ? irregularity.lr : 50);
      const ix = Number.isFinite(irregularity.x) ? irregularity.x : 0;
      const iy = Number.isFinite(irregularity.y) ? irregularity.y : 0;
      const ir = Number.isFinite(irregularity.r) ? irregularity.r : 0;

      // Multi-harmonic spatial excitation at track irregularity wavelengths
      const kx = (2 * Math.PI * safeDistanceM) / lx;
      const ky = (2 * Math.PI * safeDistanceM) / ly;
      const kr = (2 * Math.PI * safeDistanceM) / lr;

      const waveX = 0.65 * Math.sin(kx) + 0.35 * Math.sin(kx * 2.31 + 1.1);
      const waveY = 0.65 * Math.sin(ky + 0.7) + 0.35 * Math.sin(ky * 2.73 + 2.2);
      const waveR = 0.65 * Math.sin(kr + 1.9) + 0.35 * Math.sin(kr * 1.93 + 0.4);

      targetX += ix * waveX * speedFactor;
      targetY += iy * waveY * speedFactor;
      targetRoll += ir * waveR * speedFactor;
    }

    // Subtle lateral centrifugal sway & body roll on curves
    const latAccel = Math.max(-2.5, Math.min(2.5, safeSpeedMs * safeSpeedMs * safeCurvature));
    targetX += latAccel * 0.012;
    targetRoll += -latAccel * 0.008;

    // Acceleration / braking cab pitch (nose lifts on +accel, dips on -accel)
    const clampedAccel = Math.max(-2.5, Math.min(2.5, safeAccelMs2));
    const targetPitch = clampedAccel * 0.009;

    stepDampedSpring(this.swayX, targetX, 11.0, 0.55, safeDt);
    stepDampedSpring(this.bounceY, targetY, 14.0, 0.5, safeDt);
    stepDampedSpring(this.pitch, targetPitch, 6.5, 0.65, safeDt);
    stepDampedSpring(this.roll, targetRoll, 9.0, 0.6, safeDt);

    return this.getOffset();
  }

  getOffset(): CabVibrationOffset {
    return {
      offsetX: this.swayX.pos,
      offsetY: this.bounceY.pos,
      pitchRad: this.pitch.pos,
      rollRad: this.roll.pos,
    };
  }
}
