import { expect, it } from 'vitest';
import { flipFrame, repairFlips } from '../src/retarget/flips';
import { JOINTS, type PoseFrame } from '../src/types';

/** A body turned by `yaw`, swinging its limbs so that no two frames are alike. */
function body(i: number, yaw: number): PoseFrame {
  const joints = new Float32Array(JOINTS.length * 3);
  JOINTS.forEach((n, j) => {
    const side = n.startsWith('left') ? 1 : n.startsWith('right') ? -1 : 0;
    const height = /Shoulder|Eye|Ear|nose/.test(n) ? 0.5 : /Elbow/.test(n) ? 0.25 : /Hip/.test(n) ? 0 : /Knee/.test(n) ? -0.4 : -0.8;
    const x = /Elbow|Knee|Ankle|Wrist/.test(n) ? 0.15 * side * Math.sin(i / 5) + 0.05 : 0;
    const y = 0.18 * side;
    joints.set([x * Math.cos(yaw) - y * Math.sin(yaw), x * Math.sin(yaw) + y * Math.cos(yaw), height], j * 3);
  });
  return { timeMs: i * 33, joints, confidence: new Float32Array(JOINTS.length).fill(1), image: new Float32Array(JOINTS.length * 2), root: null };
}
const same = (a: PoseFrame[], b: PoseFrame[]): boolean => a.every((f, i) => f.joints.every((v, k) => Math.abs(v - b[i]!.joints[k]!) < 1e-6));

it('undoes short and longer front/back mistakes', () => {
  const truth = Array.from({ length: 90 }, (_, i) => body(i, 0.3));
  const seen = truth.map((f, i) => (i === 10 || (i >= 40 && i < 52) ? flipFrame(f) : f));
  const { frames, flipped } = repairFlips(seen);
  expect(flipped).toBe(13);
  expect(same(frames, truth)).toBe(true);
});

it('leaves a real spin alone', () => {
  const spin = Array.from({ length: 60 }, (_, i) => body(i, (i / 30) * 2 * Math.PI));
  expect(repairFlips(spin).flipped).toBe(0);
});

it('believes the detector when someone really faces away throughout', () => {
  expect(repairFlips(Array.from({ length: 60 }, (_, i) => body(i, Math.PI))).flipped).toBe(0);
});
