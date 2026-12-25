import { JOINT_INDEX, JOINTS, type JointName, type PoseFrame } from '../types';

/**
 * From one camera, a person facing towards it and one facing away can look alike, and detectors sometimes pick the
 * wrong one for a while: left and right are swapped and depth is mirrored. A real turn is continuous; a mistake jumps
 * in and jumps back out. With the whole clip at hand, choose for every frame either the detection or its flipped
 * reading so that the body moves as little as possible overall.
 */

const SWAP = JOINTS.map((n) => {
  const other = n.startsWith('left') ? n.replace('left', 'right') : n.replace('right', 'left');
  return JOINT_INDEX[other as JointName];
});
const BODY = (['leftShoulder', 'rightShoulder', 'leftElbow', 'rightElbow', 'leftHip', 'rightHip', 'leftKnee', 'rightKnee', 'leftAnkle', 'rightAnkle'] as const)
  .map((n) => JOINT_INDEX[n]);

/** The other body that projects to (nearly) the same picture. */
export function flipFrame(f: PoseFrame): PoseFrame {
  const joints = new Float32Array(f.joints.length);
  const confidence = new Float32Array(f.confidence.length);
  const image = new Float32Array(f.image.length);
  SWAP.forEach((src, i) => {
    joints[i * 3] = -f.joints[src * 3]!;
    joints[i * 3 + 1] = f.joints[src * 3 + 1]!;
    joints[i * 3 + 2] = f.joints[src * 3 + 2]!;
    confidence[i] = f.confidence[src]!;
    image[i * 2] = f.image[src * 2]!;
    image[i * 2 + 1] = f.image[src * 2 + 1]!;
  });
  return { ...f, joints, confidence, image };
}

function distance(a: PoseFrame, b: PoseFrame): number {
  let sum = 0;
  for (const i of BODY) {
    sum += Math.hypot(a.joints[i * 3]! - b.joints[i * 3]!, a.joints[i * 3 + 1]! - b.joints[i * 3 + 1]!, a.joints[i * 3 + 2]! - b.joints[i * 3 + 2]!);
  }
  return sum / BODY.length;
}

/** Metres of average joint movement a flipped frame must save per second to be believed over the detector. */
const DOUBT = 0.6;
/** Movement beyond this between frames counts no more: both readings may be far off after a cut. */
const MAX_JUMP = 0.5;

export function repairFlips(frames: PoseFrame[]): { frames: PoseFrame[]; flipped: number } {
  if (frames.length < 3) return { frames, flipped: 0 };
  const options = frames.map((f) => [f, flipFrame(f)] as const);
  const from: [number, number][] = [];
  let cost: [number, number] = [0, DOUBT / 30];
  for (let i = 1; i < frames.length; i++) {
    const seconds = Math.min(0.1, (frames[i]!.timeMs - frames[i - 1]!.timeMs) / 1000);
    const next: [number, number] = [0, 0];
    const back: [number, number] = [0, 0];
    for (const now of [0, 1] as const) {
      const via = ([0, 1] as const).map((old) => cost[old] + Math.min(MAX_JUMP, distance(options[i - 1]![old], options[i]![now])));
      back[now] = via[0]! <= via[1]! ? 0 : 1;
      next[now] = via[back[now]!]! + (now ? DOUBT * seconds : 0);
    }
    from.push(back);
    cost = next;
  }
  let state = cost[0] <= cost[1] ? 0 : 1;
  const out = new Array<PoseFrame>(frames.length);
  let flipped = 0;
  for (let i = frames.length - 1; i >= 0; i--) {
    out[i] = options[i]![state as 0 | 1];
    flipped += state;
    if (i > 0) state = from[i - 1]![state as 0 | 1];
  }
  return { frames: out, flipped };
}
