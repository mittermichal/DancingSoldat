/** MDX: skeleton and animation frames. Mirrors R_CalcBone in ET:Legacy src/renderer/tr_animation_mdm.c. */
import type { BoneInfo, Skeleton, SkeletonPose, Vec3 } from '../types';
import { Reader } from './reader';

const FRAME = 52; // mdxFrame_t
const BONE_FRAME = 12; // mdxBoneFrameCompressed_t
const BONE_INFO = 80; // mdxBoneInfo_t
const SHORT_TO_RAD = Math.PI / 32768;

export interface MdxSkeleton extends Skeleton {
  torsoParent: number;
  /** Bounds of a stock frame in model space; the stock file's are roomy (10 to 50 units of slack). */
  frameBounds(frame: number): { min: Vec3; max: Vec3 };
}

export function createPose(boneCount: number): SkeletonPose {
  return { rot: new Float32Array(9 * boneCount), pos: new Float32Array(3 * boneCount) };
}

export function parseMdx(bytes: Uint8Array): MdxSkeleton {
  const r = new Reader(bytes, 'MDX');
  r.header(96, 'MDXW', 2);
  const numFrames = r.count(72, 1 << 20, 'frame count');
  const numBones = r.count(76, 128, 'bone count');
  const ofsFrames = r.i32(80);
  const ofsBones = r.i32(84);
  const torsoParent = r.i32(88);
  const stride = FRAME + BONE_FRAME * numBones;
  r.range(ofsFrames, numFrames, stride, 'frames');
  r.range(ofsBones, numBones, BONE_INFO, 'bones');

  const bones: BoneInfo[] = [];
  for (let i = 0; i < numBones; i++) {
    const at = ofsBones + i * BONE_INFO;
    const parent = r.i32(at + 64);
    if (parent < -1 || parent >= i) r.fail(`bone ${i} has a bad parent (${parent})`);
    bones.push({ name: r.str(at), parent, torsoWeight: r.f32(at + 68), parentDist: r.f32(at + 72) });
  }

  const frameAt = (frame: number): number => {
    if (!Number.isInteger(frame) || frame < 0 || frame >= numFrames) throw new RangeError(`MDX: no frame ${frame}`);
    return ofsFrames + frame * stride;
  };

  return {
    bones,
    numFrames,
    torsoParent,
    frameBounds(frame) {
      const at = frameAt(frame);
      // The stock file has the maximum first, so do not rely on the order.
      const corner = (pick: (a: number, b: number) => number): Vec3 =>
        [0, 4, 8].map((o) => pick(r.f32(at + o), r.f32(at + 12 + o))) as Vec3;
      return { min: corner(Math.min), max: corner(Math.max) };
    },
    sampleFrame(frame, out = createPose(numBones)) {
      const at = frameAt(frame);
      const { rot, pos } = out;
      for (let b = 0; b < numBones; b++) {
        const c = at + FRAME + b * BONE_FRAME;
        anglesToMatrix(r.i16(c) * SHORT_TO_RAD, r.i16(c + 2) * SHORT_TO_RAD, r.i16(c + 4) * SHORT_TO_RAD, rot, b * 9);

        const { parent, parentDist } = bones[b]!;
        if (parent < 0) {
          for (let k = 0; k < 3; k++) pos[b * 3 + k] = r.f32(at + 40 + k * 4); // parentOffset
        } else {
          const pitch = r.i16(c + 8) * SHORT_TO_RAD;
          const yaw = r.i16(c + 10) * SHORT_TO_RAD;
          const flat = Math.cos(pitch) * parentDist;
          pos[b * 3] = pos[parent * 3]! + flat * Math.cos(yaw);
          pos[b * 3 + 1] = pos[parent * 3 + 1]! + flat * Math.sin(yaw);
          pos[b * 3 + 2] = pos[parent * 3 + 2]! - parentDist * Math.sin(pitch);
        }
      }
      return out;
    },
  };
}

/**
 * AnglesToAxis: the ROWS are forward, left and up. The engine uses that array directly as a column-vector matrix
 * (out[r] = m[r] . v) without transposing it, and so do we.
 */
function anglesToMatrix(pitch: number, yaw: number, roll: number, m: Float32Array, o: number): void {
  const sp = Math.sin(pitch), cp = Math.cos(pitch);
  const sy = Math.sin(yaw), cy = Math.cos(yaw);
  const sr = Math.sin(roll), cr = Math.cos(roll);
  m[o] = cp * cy;
  m[o + 1] = cp * sy;
  m[o + 2] = -sp;
  m[o + 3] = sr * sp * cy - cr * sy;
  m[o + 4] = sr * sp * sy + cr * cy;
  m[o + 5] = sr * cp;
  m[o + 6] = cr * sp * cy + sr * sy;
  m[o + 7] = cr * sp * sy - sr * cy;
  m[o + 8] = cr * cp;
}
