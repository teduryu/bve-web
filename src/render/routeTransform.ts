import * as THREE from 'three';
import type { StructurePlacement } from '../parsers/map/index.ts';
import type { TrackPose } from '../route/index.ts';

const DEG2RAD = Math.PI / 180;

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
 * Converts a BVE left-handed world position `(x, y, z)` to Three.js right-handed `(x, y, -z)`.
 */
export function bvePositionToThree(pose: Pick<TrackPose, 'x' | 'y' | 'z'>): THREE.Vector3 {
  return new THREE.Vector3(pose.x, pose.y, -pose.z);
}
