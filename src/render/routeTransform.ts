import * as THREE from 'three';
import type { StructurePlacement } from '../parsers/map/index.ts';
import type { TrackPose } from '../route/index.ts';

const DEG2RAD = Math.PI / 180;

/**
 * Projects a BVE world-space horizontal offset `(dx, dz)` into the own-track local
 * lateral X axis by rotating by `-ownYaw`, then adds any local emitter X offset.
 */
export function worldOffsetToTrackLocalX(
  dx: number,
  dz: number,
  ownYaw: number,
  emitterOffsetX = 0,
): number {
  const cosY = Math.cos(ownYaw);
  const sinY = Math.sin(ownYaw);
  return dx * cosY - dz * sinY + emitterOffsetX;
}

/**
 * Converts a BVE left-handed world `TrackPose` into a Three.js right-handed basis matrix
 * where local `+X` = right, `+Y` = up, and `-Z` = forward along the track.
 */
export function trackPoseToThreeMatrix(
  pose: TrackPose,
  tiltMode = 3,
  target = new THREE.Matrix4(),
): THREE.Matrix4 {
  const usePitch = tiltMode === 1 || tiltMode === 3 ? pose.pitch : 0;
  const useRoll = tiltMode === 2 || tiltMode === 3 ? pose.roll : 0;

  const cosY = Math.cos(pose.yaw);
  const sinY = Math.sin(pose.yaw);
  const cosP = Math.cos(usePitch);
  const sinP = Math.sin(usePitch);

  // Forward in Three.js RH (z -> -z)
  const fx = cosP * sinY;
  const fy = sinP;
  const fz = -cosP * cosY;

  // Back = -Forward (+Z axis of local object)
  const back = new THREE.Vector3(-fx, -fy, -fz).normalize();
  // Horizontal Right in Three.js RH: (cosY, 0, sinY)
  const right = new THREE.Vector3(cosY, 0, sinY).normalize();
  // Up = Back x Right
  const up = new THREE.Vector3().crossVectors(back, right).normalize();
  // Re-orthogonalize Right = Up x Back
  right.crossVectors(up, back).normalize();

  // Apply cant roll around forward axis (-back)
  if (Math.abs(useRoll) > 1e-6) {
    // Positive cant on a right curve (R > 0) banks clockwise looking forward (+useRoll around forward axis)
    const rollQuat = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(fx, fy, fz).normalize(),
      useRoll,
    );
    right.applyQuaternion(rollQuat);
    up.applyQuaternion(rollQuat);
  }

  target.makeBasis(right, up, back);
  target.setPosition(pose.x, pose.y, -pose.z);
  return target;
}

/**
 * Computes the Three.js world transform matrix for a BVE `StructurePlacement` on a given `TrackPose`.
 */
export function placementToThreeMatrix(
  pose: TrackPose,
  placement: StructurePlacement,
  target = new THREE.Matrix4(),
): THREE.Matrix4 {
  const baseMat = trackPoseToThreeMatrix(pose, placement.tilt, new THREE.Matrix4());
  const localMat = new THREE.Matrix4();

  if (placement.rx !== 0 || placement.ry !== 0 || placement.rz !== 0) {
    const euler = new THREE.Euler(
      -placement.rx * DEG2RAD,
      -placement.ry * DEG2RAD,
      placement.rz * DEG2RAD,
      'YXZ',
    );
    localMat.makeRotationFromEuler(euler);
  }

  localMat.setPosition(placement.x, placement.y, -placement.z);
  return target.multiplyMatrices(baseMat, localMat);
}

/**
 * Computes the Three.js world transform matrix for an AI train car (`R-10`),
 * using a direction-aware track chord `[distanceM -> distanceM + span * direction]`
 * and applying the car's longitudinal `zOffsetM` along its own travel axis.
 */
export function aiCarToThreeMatrix(
  p0: TrackPose,
  p1: TrackPose,
  direction: 1 | -1,
  zOffsetM: number,
  target = new THREE.Matrix4(),
): THREE.Matrix4 {
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const dz = p1.z - p0.z;
  const horiz = Math.hypot(dx, dz);

  const headingPose: TrackPose =
    horiz >= 1e-5
      ? {
          ...p0,
          yaw: Math.atan2(dx, dz),
          pitch: Math.atan2(dy, horiz),
          roll: p0.roll * direction,
        }
      : {
          ...p0,
          yaw: direction < 0 ? p0.yaw + Math.PI : p0.yaw,
          pitch: p0.pitch * direction,
          roll: p0.roll * direction,
        };

  return placementToThreeMatrix(
    headingPose,
    {
      distance: 0,
      structureKey: '',
      trackKey: '0',
      x: 0,
      y: 0,
      z: zOffsetM,
      rx: 0,
      ry: 0,
      rz: 0,
      tilt: 3,
      span: 0,
    },
    target,
  );
}

/**
 * Converts a BVE left-handed world position `(x, y, z)` to Three.js right-handed `(x, y, -z)`.
 */
export function bvePositionToThree(pose: Pick<TrackPose, 'x' | 'y' | 'z'>): THREE.Vector3 {
  return new THREE.Vector3(pose.x, pose.y, -pose.z);
}

export interface PutBetweenParams {
  span: number;
  startRelX: number;
  startRelY: number;
  endRelX: number;
  endRelY: number;
  /** 0 = deform X and shear Y between tracks; 1 = X only */
  flag: number;
  /** Optional (`R2-L42`): extrapolate `u = vx / startRelX` linearly outside `[0, 1]` for overhangs when `flag === 0` (default: false). */
  extrapolateOverhangY?: boolean;
}

/**
 * Deforms a single local vertex `(vx, vy, vzThree)` for BVE `Structure.PutBetween(track1, track2, flag)`.
 * Handles signed lateral spans (track2 on left or right), asymmetric tapering along `zBve = -vzThree`,
 * and vertical Y-shearing between track elevations when `flag === 0`.
 */
export function deformPutBetweenVertex(
  vx: number,
  vy: number,
  vzThree: number,
  params: PutBetweenParams,
): [number, number] {
  if (Math.abs(params.startRelX) < 0.05) return [vx, vy];
  const span = Math.max(0.1, params.span);
  const zBve = -vzThree;
  const t = Math.max(0, Math.min(1, zBve / span));
  const targetRelX = params.startRelX + (params.endRelX - params.startRelX) * t;
  const rawRatio = targetRelX / params.startRelX;
  const ratioX =
    rawRatio >= 0
      ? Math.max(0.05, Math.min(5.0, rawRatio))
      : Math.max(-5.0, Math.min(-0.05, rawRatio));
  const newX = vx * ratioX;

  let newY = vy;
  if (params.flag === 0) {
    const rawU = vx / params.startRelX;
    const u = params.extrapolateOverhangY ? rawU : Math.max(0, Math.min(1, rawU));
    const targetRelY = params.startRelY + (params.endRelY - params.startRelY) * t;
    newY = vy + u * targetRelY;
  }

  return [newX, newY];
}

/**
 * Projects track 2's world offset relative to track 1 into track 1's local `(right, up)` basis,
 * accounting for cant (`roll`) and gradient (`pitch`) per `tiltMode`.
 */
export function computeTrackRelativeXY(
  p1: TrackPose,
  p2: TrackPose,
  tiltMode = 3,
): { relX: number; relY: number } {
  const mat = trackPoseToThreeMatrix(p1, tiltMode);
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const back = new THREE.Vector3();
  mat.extractBasis(right, up, back);
  const delta = new THREE.Vector3(p2.x - p1.x, p2.y - p1.y, -(p2.z - p1.z));
  return {
    relX: delta.dot(right),
    relY: delta.dot(up),
  };
}

/**
 * Deforms a cloned `BufferGeometry` in-place for BVE `Structure.PutBetween`,
 * preserving smooth vertex normals via the inverse-transpose deformation Jacobian
 * and flipping triangle winding where negative `ratioX` mirrors the mesh.
 */
export function deformPutBetweenGeometry(
  geom: THREE.BufferGeometry,
  params: PutBetweenParams,
): void {
  const posAttr = geom.getAttribute('position');
  if (!posAttr || Math.abs(params.startRelX) < 0.05) return;

  const span = Math.max(0.1, params.span);
  const normAttr = geom.getAttribute('normal');
  const origZ = new Float32Array(posAttr.count);

  for (let vi = 0; vi < posAttr.count; vi++) {
    const vx = posAttr.getX(vi);
    const vy = posAttr.getY(vi);
    const vz = posAttr.getZ(vi);
    origZ[vi] = vz;

    const [nx, ny] = deformPutBetweenVertex(vx, vy, vz, params);
    posAttr.setX(vi, nx);
    posAttr.setY(vi, ny);

    if (normAttr) {
      const zBve = -vz;
      const t = Math.max(0, Math.min(1, zBve / span));
      const targetRelX = params.startRelX + (params.endRelX - params.startRelX) * t;
      const rawRatio = targetRelX / params.startRelX;
      const a =
        rawRatio >= 0
          ? Math.max(0.05, Math.min(5.0, rawRatio))
          : Math.max(-5.0, Math.min(-0.05, rawRatio));
      const inT = t > 0 && t < 1;
      const b = inT ? -vx * ((params.endRelX - params.startRelX) / (params.startRelX * span)) : 0;

      let c = 0;
      let d = 0;
      if (params.flag === 0) {
        const rawU = vx / params.startRelX;
        const u = params.extrapolateOverhangY ? rawU : Math.max(0, Math.min(1, rawU));
        const targetRelY = params.startRelY + (params.endRelY - params.startRelY) * t;
        if (params.extrapolateOverhangY || (rawU > 0 && rawU < 1)) {
          c = targetRelY / params.startRelX;
        }
        if (inT) {
          d = -u * ((params.endRelY - params.startRelY) / span);
        }
      }

      const ox = normAttr.getX(vi);
      const oy = normAttr.getY(vi);
      const oz = normAttr.getZ(vi);
      // Transform normal by (J^-1)^T so smooth vertex normals are preserved
      const invA = 1 / a;
      const tnx = ox * invA - oy * (c * invA);
      const tny = oy;
      const tnz = -ox * (b * invA) + oy * (b * c * invA - d) + oz;
      const len = Math.hypot(tnx, tny, tnz);
      if (len > 1e-8) {
        normAttr.setXYZ(vi, tnx / len, tny / len, tnz / len);
      }
    }
  }

  // Flip triangle winding for triangles in negative-ratioX regions (crossing tracks)
  if (params.startRelX * params.endRelX < 0) {
    const isNegativeRatioAt = (z0: number, z1: number, z2: number): boolean => {
      const tMid = Math.max(0, Math.min(1, -((z0 + z1 + z2) / 3) / span));
      const targetMid = params.startRelX + (params.endRelX - params.startRelX) * tMid;
      return targetMid / params.startRelX < 0;
    };
    const index = geom.getIndex();
    if (index) {
      for (let i = 0; i + 2 < index.count; i += 3) {
        const i0 = index.getX(i);
        const i1 = index.getX(i + 1);
        const i2 = index.getX(i + 2);
        if (isNegativeRatioAt(origZ[i0]!, origZ[i1]!, origZ[i2]!)) {
          index.setX(i + 1, i2);
          index.setX(i + 2, i1);
        }
      }
      index.needsUpdate = true;
    } else {
      const attrNames = Object.keys(geom.attributes);
      for (let i = 0; i + 2 < posAttr.count; i += 3) {
        if (isNegativeRatioAt(origZ[i]!, origZ[i + 1]!, origZ[i + 2]!)) {
          for (const name of attrNames) {
            const attr = geom.getAttribute(name);
            if (!attr) continue;
            const itemSize = attr.itemSize;
            for (let k = 0; k < itemSize; k++) {
              const idx1 = (i + 1) * itemSize + k;
              const idx2 = (i + 2) * itemSize + k;
              const tmp = attr.array[idx1]!;
              (attr.array as Float32Array)[idx1] = attr.array[idx2]!;
              (attr.array as Float32Array)[idx2] = tmp;
            }
            attr.needsUpdate = true;
          }
        }
      }
    }
  }

  posAttr.needsUpdate = true;
  if (normAttr) {
    normAttr.needsUpdate = true;
  } else {
    geom.computeVertexNormals();
  }
  geom.computeBoundingSphere();
}

/**
 * Fail-safe BVE signal aspect structure key resolver:
 * 1. Exact aspect match if defined
 * 2. Nearest more-restrictive (lower) defined aspect <= requested aspect
 * 3. Lowest defined aspect key if none is <= requested aspect
 */
export function resolveSignalAspectStructureKey(
  aspectStructureKeys: ReadonlyMap<number, string>,
  aspect: number,
): string | undefined {
  const exact = aspectStructureKeys.get(aspect);
  if (exact !== undefined) return exact;

  let bestLowerKey = -Infinity;
  let bestLowerVal: string | undefined;
  let minKey = Infinity;
  let minVal: string | undefined;

  for (const [k, v] of aspectStructureKeys) {
    if (k <= aspect && k > bestLowerKey) {
      bestLowerKey = k;
      bestLowerVal = v;
    }
    if (k < minKey) {
      minKey = k;
      minVal = v;
    }
  }

  return bestLowerVal ?? minVal;
}
