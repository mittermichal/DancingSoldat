import { REST_FRAME } from '../retarget/retargeter';
import type { Skeleton, SkeletonPose, Vec3 } from '../types';
import { AXES, CM_PER_UNIT, mul, transpose, type M3 } from './bvh';
import { decodeSync, type VideoSync } from './video-sync';

/** A motion that is ready to play: no detection or retargeting involved. */
export interface Motion {
  durationSeconds: number;
  /** Link to the original video, when the file has it. */
  sync: VideoSync | null;
  /** `filmed` is the offset that puts him onto the dancer in the picture. Null outside the motion. The result is reused by the next call. */
  sample(seconds: number): { pose: SkeletonPose; offset: Vec3; filmed: Vec3 | null } | null;
}

interface Joint {
  name: string;
  parent: number;
  channels: string[];
  firstChannel: number;
}

const RAD = Math.PI / 180;
function rotation(axis: string, degrees: number): M3 {
  const c = Math.cos(degrees * RAD);
  const s = Math.sin(degrees * RAD);
  if (axis === 'X') return [1, 0, 0, 0, c, -s, 0, s, c];
  if (axis === 'Y') return [c, 0, s, 0, 1, 0, -s, 0, c];
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

/** Reads motions saved by this app: BVH with the game's own bones and rest pose. */
export function parseBvh(text: string, skeleton: Skeleton): Motion {
  const split = text.search(/^\s*MOTION\s*$/m);
  if (!/^\s*HIERARCHY/.test(text) || split < 0) throw new Error('This is not a BVH file.');
  const joints: Joint[] = [];
  const stack: number[] = [];
  let next = -1;
  let channelCount = 0;
  let sync: VideoSync | null = null;
  for (const line of text.slice(0, split).split('\n')) {
    const words = line.trim().split(/\s+/);
    if (words[0] === 'ROOT' || words[0] === 'JOINT') {
      next = joints.push({ name: words.slice(1).join('_'), parent: stack.at(-1) ?? -1, channels: [], firstChannel: 0 }) - 1;
    } else if (words[0] === 'End') {
      next = stack.at(-1) ?? -1;
      sync ??= decodeSync(words[2]);
    }
    else if (words[0] === '{') stack.push(next);
    else if (words[0] === '}') stack.pop();
    else if (words[0] === 'CHANNELS') {
      const joint = joints[stack.at(-1)!]!;
      joint.channels = words.slice(2);
      joint.firstChannel = channelCount;
      channelCount += joint.channels.length;
    }
  }
  const { bones } = skeleton;
  const jointOf = bones.map((b) => joints.findIndex((j) => j.name === b.name.replace(/\s+/g, '_')));
  if (jointOf.includes(-1)) {
    throw new Error('It uses a different skeleton. Only motions saved by this app can be opened for now.');
  }

  const lines = text.slice(split).trim().split('\n');
  const frameTime = Number(/Frame Time:\s*(\S+)/.exec(lines[2] ?? '')?.[1]);
  const rows = lines.slice(3).filter((l) => l.trim());
  if (!(frameTime > 0) || !rows.length) throw new Error('The file contains no motion.');
  const data = new Float32Array(rows.length * channelCount);
  rows.forEach((row, r) => {
    const values = row.trim().split(/\s+/).map(Number);
    if (values.length !== channelCount || !values.every(Number.isFinite)) throw new Error(`Frame ${r + 1} is damaged.`);
    data.set(values, r * channelCount);
  });

  const rest = skeleton.sampleFrame(REST_FRAME);
  const restRot = bones.map((_, i) => rest.rot.slice(i * 9, i * 9 + 9));
  const pose: SkeletonPose = { rot: new Float32Array(bones.length * 9), pos: new Float32Array(bones.length * 3) };
  const back = transpose(AXES);
  const load = (frame: number): void => {
    const row = data.subarray(frame * channelCount, (frame + 1) * channelCount);
    const turned: M3[] = []; // away from the rest pose, in model space
    bones.forEach((bone, i) => {
      const joint = joints[jointOf[i]!]!;
      let local: M3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
      const at: Vec3 = [0, 0, 0];
      joint.channels.forEach((channel, c) => {
        const value = row[joint.firstChannel + c]!;
        const axis = channel[0]!.toUpperCase();
        if (/rotation/i.test(channel)) local = mul(local, rotation(axis, value));
        else at['XYZ'.indexOf(axis)] = value / CM_PER_UNIT;
      });
      const inModel = mul(mul(back, local), AXES);
      const p = bone.parent;
      turned[i] = p < 0 ? inModel : mul(turned[p]!, inModel);
      pose.rot.set(mul(turned[i]!, restRot[i]!), i * 9);
      if (p < 0) pose.pos.set([at[2], at[0], at[1] - 24], i * 3);
      else {
        const m = turned[p]!;
        const d = [0, 1, 2].map((k) => rest.pos[i * 3 + k]! - rest.pos[p * 3 + k]!);
        for (let k = 0; k < 3; k++) pose.pos[i * 3 + k] = pose.pos[p * 3 + k]! + m[k * 3]! * d[0]! + m[k * 3 + 1]! * d[1]! + m[k * 3 + 2]! * d[2]!;
      }
    });
  };
  let loaded = -1;
  return {
    durationSeconds: rows.length * frameTime,
    sync,
    sample(seconds) {
      const frame = Math.floor(seconds / frameTime + 1e-6);
      if (frame < 0 || frame >= rows.length) return null;
      if (frame !== loaded) load(frame);
      loaded = frame;
      const place = sync?.place.subarray(frame * 3, frame * 3 + 3);
      const known = place?.length === 3 && place.every(Number.isFinite);
      return { pose, offset: [0, 0, 0], filmed: known ? ([0, 1, 2].map((k) => place[k]! - pose.pos[k]!) as Vec3) : null };
    },
  };
}
