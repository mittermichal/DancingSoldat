import { expect, it } from 'vitest';
import { createPictureFit } from '../src/retarget/fit-to-picture';
import { JOINT_INDEX, JOINTS, type JointName, type PoseFrame, type Skeleton, type SkeletonPose } from '../src/types';

it('finds the place from which a character was seen', () => {
  const names = ['UpperArm', 'Forearm', 'Hand', 'Thigh', 'Calf', 'Foot'];
  const parts = ['Shoulder', 'Elbow', 'Wrist', 'Hip', 'Knee', 'Ankle'];
  const bones = ['L', 'R'].flatMap((s) => names.map((n) => ({ name: `Bip01 ${s} ${n}` })));
  const fit = createPictureFit({ bones } as unknown as Skeleton);
  const pose = { pos: new Float32Array(36), rot: new Float32Array(0) } as SkeletonPose;
  const frame = { timeMs: 0, joints: new Float32Array(0), root: null, image: new Float32Array(JOINTS.length * 2), confidence: new Float32Array(JOINTS.length) } as PoseFrame;
  const at = [-150, 22, -9];
  for (let i = 0; i < 12; i++) {
    const p = [Math.sin(i * 5) * 9, i < 6 ? 8 + i : -8 - i, 30 - (i % 6) * 11];
    pose.pos.set(p, i * 3);
    const depth = -(p[0]! + at[0]!);
    const j = JOINT_INDEX[`${i < 6 ? 'left' : 'right'}${parts[i % 6]}` as JointName];
    frame.image[j * 2] = 0.5 + (1.9 * (p[1]! + at[1]!)) / depth / 1.6;
    frame.image[j * 2 + 1] = 0.5 - (1.9 * (p[2]! + at[2]!)) / depth;
    frame.confidence[j] = 0.9;
  }
  fit(pose, frame, 1.9, 1.6)!.forEach((v, k) => expect(v).toBeCloseTo(at[k]!, 2));
  frame.confidence.fill(0.1);
  expect(fit(pose, frame, 1.9, 1.6)).toBeNull();
});
