import type { Vec3 } from '../types';

/**
 * Both models use camera axes: x image right, y down, z away from the camera.
 * PoseFrame axes: +X towards the camera, +Y image right, +Z up.
 */
export function cameraToPose(x: number, y: number, z: number): Vec3 {
  return [-z, x, -y];
}

/** Focal length in pixels assumed for an uncalibrated camera (InstantHMR's default: 1.05 x the image diagonal). */
export function assumedFocal(width: number, height: number): number {
  return 1.05 * Math.hypot(width, height);
}

/** Converts camera-space points (n * 3, metres) to PoseFrame joints around the midpoint of points `hipL` and `hipR`. */
export function toHipCentred(cam: ArrayLike<number>, hipL: number, hipR: number): { joints: Float32Array; hip: Vec3 } {
  const mid = (k: number) => (cam[hipL * 3 + k]! + cam[hipR * 3 + k]!) / 2;
  const hip: Vec3 = [mid(0), mid(1), mid(2)];
  const joints = new Float32Array(cam.length);
  for (let i = 0; i < cam.length; i += 3) {
    joints.set(cameraToPose(cam[i]! - hip[0], cam[i + 1]! - hip[1], cam[i + 2]! - hip[2]), i);
  }
  return { joints, hip };
}

/**
 * Where the body must be for its 3D joints to project onto their image points, by linear least squares.
 * `cam`: n * 3 camera axes; `px`: n * 2 pixels; `weights`: n. Returns the camera-space translation, or null if undefined.
 */
export function solveTranslation(
  cam: ArrayLike<number>, px: ArrayLike<number>, weights: ArrayLike<number>, width: number, height: number,
): Vec3 | null {
  const f = assumedFocal(width, height);
  // Per point: X - u Z = u z - x and Y - v Z = v z - y. X and Y are eliminated from the normal equations by hand.
  let w = 0, su = 0, sv = 0, suv2 = 0, sa = 0, sb = 0, suv = 0;
  for (let i = 0; i < weights.length; i++) {
    const wi = weights[i]!;
    if (!(wi > 0)) continue;
    const u = (px[i * 2]! - width / 2) / f;
    const v = (px[i * 2 + 1]! - height / 2) / f;
    const a = u * cam[i * 3 + 2]! - cam[i * 3]!;
    const b = v * cam[i * 3 + 2]! - cam[i * 3 + 1]!;
    w += wi;
    su += wi * u;
    sv += wi * v;
    suv2 += wi * (u * u + v * v);
    sa += wi * a;
    sb += wi * b;
    suv += wi * (u * a + v * b);
  }
  if (w <= 0) return null;
  const spread = suv2 - (su * su + sv * sv) / w;
  if (!(spread > 1e-7 * w)) return null; // all points in one spot
  const z = ((su * sa + sv * sb) / w - suv) / spread;
  return z > 0.3 && z < 50 ? [(sa + su * z) / w, (sb + sv * z) / w, z] : null;
}
