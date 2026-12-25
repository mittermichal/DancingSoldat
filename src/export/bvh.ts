import { REST_FRAME } from '../retarget/retargeter';
import type { PoseFrame, Skeleton, SkeletonPose, Vec3 } from '../types';
import { frameCount, replay, type Take, type TakeSettings } from './take';
import { encodeSync, type VideoSync } from './video-sync';

/** What is needed to store the link to the video along with the motion. */
export interface SyncSource {
  info: Omit<VideoSync, 'place'>;
  /** Offset that puts a pose onto the dancer in the picture. */
  fit: (pose: SkeletonPose, seen: PoseFrame) => Vec3 | null;
}

/** A soldier is about 66 units tall; BVH files are conventionally in centimetres. */
export const CM_PER_UNIT = 2.7;
const DEG = 180 / Math.PI;

export type M3 = number[];
export const mul = (a: ArrayLike<number>, b: ArrayLike<number>): M3 => {
  const o = new Array<number>(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3]! * b[c]! + a[r * 3 + 1]! * b[3 + c]! + a[r * 3 + 2]! * b[6 + c]!;
  return o;
};
export const transpose = (m: ArrayLike<number>): M3 => [m[0]!, m[3]!, m[6]!, m[1]!, m[4]!, m[7]!, m[2]!, m[5]!, m[8]!];

/** ET (X forward, Y left, Z up) to BVH (Z forward, X left, Y up). */
const vec = (x: number, y: number, z: number): [number, number, number] => [y, z, x];
export const AXES: M3 = [0, 1, 0, 0, 0, 1, 1, 0, 0];
const matrix = (m: M3): M3 => mul(mul(AXES, m), transpose(AXES));

/** Angles for channels "Zrotation Xrotation Yrotation", i.e. m = Rz * Rx * Ry. */
function eulerZXY(m: M3): [number, number, number] {
  const sx = Math.min(1, Math.max(-1, m[7]!));
  const x = Math.asin(sx);
  if (Math.abs(sx) > 0.99999) return [Math.atan2(m[3]!, m[0]!) * DEG, x * DEG, 0];
  return [Math.atan2(-m[1]!, m[4]!) * DEG, x * DEG, Math.atan2(-m[6]!, m[8]!) * DEG];
}

/** Motion as BVH, with the stock standing pose (arms hanging) as rest pose. */
export function takeToBvh(take: Take, skeleton: Skeleton, settings: TakeSettings, fps = 30, sync: SyncSource | null = null): string {
  const { bones } = skeleton;
  const rest = skeleton.sampleFrame(REST_FRAME);
  const restInverse = bones.map((_, i) => transpose(rest.rot.subarray(i * 9, i * 9 + 9)));
  const children = bones.map((_, i) => bones.flatMap((b, j) => (b.parent === i ? [j] : [])));
  const num = (v: number): string => (Math.abs(v) < 5e-5 ? '0' : v.toFixed(4));
  const scaled = (x: number, y: number, z: number): string => vec(x, y, z).map((v) => num(v * CM_PER_UNIT)).join(' ');

  const out: string[] = ['HIERARCHY'];
  const order: number[] = [];
  let syncLine = -1;
  const joint = (i: number, depth: number): void => {
    const tab = '  '.repeat(depth);
    const p = bones[i]!.parent;
    order.push(i);
    const d = [0, 1, 2].map((k) => (p < 0 ? 0 : rest.pos[i * 3 + k]! - rest.pos[p * 3 + k]!));
    out.push(`${tab}${p < 0 ? 'ROOT' : 'JOINT'} ${bones[i]!.name.replace(/\s+/g, '_')}`, `${tab}{`);
    out.push(`${tab}  OFFSET ${scaled(d[0]!, d[1]!, d[2]!)}`);
    out.push(`${tab}  CHANNELS ${p < 0 ? '6 Xposition Yposition Zposition' : '3'} Zrotation Xrotation Yrotation`);
    if (children[i]!.length) children[i]!.forEach((c) => joint(c, depth + 1));
    else {
      const len = /Head/.test(bones[i]!.name) ? 6 : 1.5;
      const tip = [0, 3, 6].map((k) => rest.rot[i * 9 + k]! * len);
      if (syncLine < 0) syncLine = out.length;
      out.push(`${tab}  End Site`, `${tab}  {`, `${tab}    OFFSET ${scaled(tip[0]!, tip[1]!, tip[2]!)}`, `${tab}  }`);
    }
    out.push(`${tab}}`);
  };
  joint(0, 0);
  out.push('MOTION', `Frames: ${frameCount(take, fps)}`, `Frame Time: ${(1 / fps).toFixed(9)}`);

  const place = new Float32Array(frameCount(take, fps) * 3).fill(NaN);
  for (const { index, pose, offset, seen } of replay(take, skeleton, settings, fps)) {
    const at = seen && sync?.fit(pose, seen);
    if (at) place.set(at.map((v, k) => v + pose.pos[k]!), index * 3);
    // Each bone's rotation away from the rest pose, in model space.
    const world = bones.map((_, i) => mul(pose.rot.subarray(i * 9, i * 9 + 9), restInverse[i]!));
    const line = [scaled(pose.pos[0]! + offset[0], pose.pos[1]! + offset[1], pose.pos[2]! + offset[2] + 24)];
    for (const i of order) {
      const p = bones[i]!.parent;
      const local = p < 0 ? world[i]! : mul(transpose(world[p]!), world[i]!);
      line.push(eulerZXY(matrix(local)).map(num).join(' '));
    }
    out.push(line.join(' '));
  }
  if (sync) out[syncLine] += ` ${encodeSync({ ...sync.info, place })}`;
  return out.join('\n') + '\n';
}
