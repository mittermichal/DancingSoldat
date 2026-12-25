import { existsSync, readFileSync } from 'node:fs';
import { unzipSync } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseMdx } from '../src/format/mdx';
import { mirrorFrame, REST_FRAME, Retargeter } from '../src/retarget/retargeter';
import { PoseTrack } from '../src/retarget/track';
import { JOINT_INDEX, JOINTS, type JointName, type PoseFrame, type Skeleton, type SkeletonPose, type Vec3 } from '../src/types';

const PAK = 'local/pak0.pk3';
const UNITS = 39;
let sk: Skeleton;

const BONE: Partial<Record<string, string>> = {
  Shoulder: 'UpperArm', Elbow: 'Forearm', Wrist: 'Hand', Index: 'Finger1', Pinky: 'Finger4', Thumb: 'Finger0',
  Hip: 'Thigh', Knee: 'Calf', Ankle: 'Foot',
};
const bone = (n: string): number => sk.bones.findIndex((b) => b.name === `Bip01 ${n}`);
const at = (p: SkeletonPose, b: number, local: Vec3 = [0, 0, 0]): Vec3 =>
  [0, 1, 2].map((r) => p.pos[b * 3 + r]! + local.reduce((s, v, c) => s + p.rot[b * 9 + r * 3 + c]! * v, 0)) as Vec3;

/** What a perfect detector would report for a stock animation frame. */
function observe(p: SkeletonPose, timeMs = 0): PoseFrame {
  const joints = new Float32Array(JOINTS.length * 3);
  const put = (n: JointName, v: Vec3): void => joints.set(v, JOINT_INDEX[n] * 3);
  for (const side of ['left', 'right'] as const) {
    const S = side === 'left' ? 'L' : 'R';
    const z = side === 'left' ? 1 : -1;
    for (const [j, b] of Object.entries(BONE)) put(`${side}${j}` as JointName, at(p, bone(`${S} ${b}`)));
    put(`${side}Heel`, at(p, bone(`${S} Foot`), [5.35, -2, 0]));
    put(`${side}FootIndex`, at(p, bone(`${S} Toe0`), [2, 0, 0]));
    const head = bone('Head');
    // Local axes of the head with its 12 degree pitch taken out.
    const h = (f: number, u: number, l: number): Vec3 => at(p, head, [2 + 0.208 * f + 0.978 * u, 0.978 * f - 0.208 * u, l]);
    put(`${side}Ear`, h(0, 0, 3 * z));
    put(`${side}Eye`, h(3.5, 0.6, 1.2 * z));
    put('nose', h(4.5, -0.6, 0));
  }
  const l = JOINT_INDEX.leftHip * 3;
  const r = JOINT_INDEX.rightHip * 3;
  const hip = [0, 1, 2].map((i) => (joints[l + i]! + joints[r + i]!) / 2);
  for (let i = 0; i < joints.length; i++) joints[i] = (joints[i]! - hip[i % 3]!) / UNITS;
  return { timeMs, joints, confidence: new Float32Array(JOINTS.length).fill(1), image: new Float32Array(JOINTS.length * 2), root: null };
}

function angle(a: SkeletonPose, b: SkeletonPose, i: number): number {
  let trace = 0;
  for (let k = 0; k < 9; k++) trace += a.rot[i * 9 + k]! * b.rot[i * 9 + k]!;
  return (Math.acos(Math.min(1, Math.max(-1, (trace - 1) / 2))) * 180) / Math.PI;
}
const median = (v: number[]): number => v.sort((x, y) => x - y)[v.length >> 1]!;

describe.skipIf(!existsSync(PAK))('Retargeter on stock animations', () => {
  beforeAll(() => {
    const name = 'animations/human/base/body.mdx';
    sk = parseMdx(unzipSync(readFileSync(PAK), { filter: (f) => f.name === name })[name]!);
  });

  it('recovers limb directions and rotations of stock poses', () => {
    const report: Record<string, { dir: number; rot: number; p95: number }> = {};
    const errs: Record<string, { dir: number[]; rot: number[] }> = {};
    const r = new Retargeter(sk, { forearmTwist: 0 }); // stock animations never twist the forearm
    for (let f = 0; f < sk.numFrames; f += 7) {
      const truth = sk.sampleFrame(f);
      r.reset();
      const { pose } = r.apply(observe(truth));
      for (const n of ['Pelvis', 'Spine3', 'Head', ...['L', 'R'].flatMap((s) => ['UpperArm', 'Forearm', 'Hand', 'Thigh', 'Calf', 'Foot'].map((b) => `${s} ${b}`))]) {
        const i = bone(n);
        const e = (errs[n] ??= { dir: [], rot: [] });
        const dot = [0, 3, 6].reduce((s, k) => s + truth.rot[i * 9 + k]! * pose.rot[i * 9 + k]!, 0);
        e.dir.push((Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI);
        e.rot.push(angle(truth, pose, i));
      }
    }
    for (const [n, e] of Object.entries(errs)) {
      report[n] = { dir: median(e.dir), rot: median(e.rot), p95: e.rot[Math.floor(e.rot.length * 0.95)]! };
    }
    if (process.env.REPORT) console.table(report);
    for (const [n, e] of Object.entries(report)) {
      // The torso is only approximate: hips and shoulders say nothing about how the spine curves between them.
      const limit = /Arm|Forearm|Thigh|Calf|Head/.test(n) ? 0.5 : n === 'Pelvis' ? 15 : 8;
      expect(e.dir, `${n} direction`).toBeLessThan(limit);
      expect(e.rot, `${n} rotation`).toBeLessThan(limit);
    }
  });

  it('keeps rotations orthonormal and bones at their proper length', () => {
    const r = new Retargeter(sk);
    const { pose } = r.apply(observe(sk.sampleFrame(2000)));
    sk.bones.forEach((b, i) => {
      const m = pose.rot.subarray(i * 9, i * 9 + 9);
      const det = m[0]! * (m[4]! * m[8]! - m[5]! * m[7]!) - m[1]! * (m[3]! * m[8]! - m[5]! * m[6]!) + m[2]! * (m[3]! * m[7]! - m[4]! * m[6]!);
      expect(det).toBeCloseTo(1, 3);
      if (b.parent < 0 || /Thigh/.test(b.name) || b.name === 'Bip01 Spine') return;
      const d = Math.hypot(...[0, 1, 2].map((k) => pose.pos[i * 3 + k]! - pose.pos[b.parent * 3 + k]!));
      expect(d).toBeCloseTo(b.parentDist, 1);
    });
  });

  it('eases limbs that are out of view back to the rest stance', () => {
    const r = new Retargeter(sk);
    const f = observe(sk.sampleFrame(2000));
    for (const n of JOINTS) if (/Knee|Ankle|Heel|Foot/.test(n)) f.confidence[JOINT_INDEX[n]] = 0;
    const { pose } = r.apply(f);
    const calf = bone('L Calf');
    const thigh = bone('L Thigh');
    const bend = [0, 3, 6].reduce((s, k) => s + pose.rot[calf * 9 + k]! * pose.rot[thigh * 9 + k]!, 0);
    expect(bend).toBeGreaterThan(0.9);
  });

  it('puts the feet on the ground, lifts them in a jump, and follows sideways steps', () => {
    const r = new Retargeter(sk);
    const stand = (t: number, root: Vec3): PoseFrame => ({ ...observe(sk.sampleFrame(REST_FRAME), t), root });
    const ground = r.apply(stand(0, [-3, 0, 0])).offset[2];
    for (let t = 33; t < 1000; t += 33) r.apply(stand(t, [-3, 0, 0]));
    const jump = [...r.apply(stand(1033, [-3, 0.5, 0.4])).offset];
    expect(jump[2]! - ground).toBeGreaterThan(8);
    expect(jump[1]).toBeGreaterThan(12);
    expect(Math.abs(ground)).toBeLessThan(3);
  });

  it('never lets the soldier leave the stage, and still shows the way back', () => {
    const r = new Retargeter(sk);
    const stand = (t: number, y: number): PoseFrame => ({ ...observe(sk.sampleFrame(REST_FRAME), t), root: [-3 + y, y, 0] });
    let far: Vec3 = [0, 0, 0];
    for (let i = 0; i <= 100; i++) far = [...r.apply(stand(i * 33, i * 0.05)).offset];
    expect(Math.abs(far[1])).toBeLessThan(25);
    expect(Math.abs(far[0])).toBeLessThan(15);
    expect(r.apply(stand(3400, 4.7)).offset[1]).toBeLessThan(far[1] - 5);
  });

  it('does not hover when the camera, not the dancer, moves', () => {
    const r = new Retargeter(sk);
    const height: number[] = [];
    let ground = 0;
    for (let i = 0; i < 120; i++) {
      const f = { ...observe(sk.sampleFrame(REST_FRAME), i * 33), root: [-3, 0, i < 30 ? 0 : 0.6] as Vec3 };
      height.push(r.apply(f).offset[2]);
      if (i === 0) ground = height[0]!;
    }
    expect(height[32]! - ground).toBeGreaterThan(8); // looks like a jump at first
    for (const h of height.slice(30 + 40)) expect(h - ground).toBeLessThan(1); // back down within 1.3 s
  });

  it('removes camera tilt', () => {
    const f = observe(sk.sampleFrame(REST_FRAME));
    const a = 20 * (Math.PI / 180);
    const tilted = { ...f, joints: f.joints.slice() };
    for (let i = 0; i < JOINTS.length; i++) {
      // Express level coordinates in the axes of a camera looking down by 20 degrees.
      const x = f.joints[i * 3]!;
      const z = f.joints[i * 3 + 2]!;
      tilted.joints[i * 3] = x * Math.cos(a) + z * Math.sin(a);
      tilted.joints[i * 3 + 2] = z * Math.cos(a) - x * Math.sin(a);
    }
    const want = new Retargeter(sk).apply(f).pose;
    const got = new Retargeter(sk, { cameraPitch: a }).apply(tilted).pose;
    sk.bones.forEach((_, i) => expect(angle(want, got, i)).toBeLessThan(0.5));
  });

  it('mirroring twice is the identity and swaps sides once', () => {
    const f = observe(sk.sampleFrame(2000));
    const m = mirrorFrame(f);
    expect(m.joints[JOINT_INDEX.leftWrist * 3 + 1]).toBeCloseTo(-f.joints[JOINT_INDEX.rightWrist * 3 + 1]!);
    expect([...mirrorFrame(m).joints]).toEqual([...f.joints]);
  });
});

describe('PoseTrack', () => {
  const frame = (timeMs: number, v: number): PoseFrame => ({
    timeMs, joints: new Float32Array([v]), confidence: new Float32Array([1]), image: new Float32Array([v]), root: [v, 0, 0],
  });
  it('interpolates, refuses gaps, and accepts out-of-order input', () => {
    const t = new PoseTrack();
    t.add(frame(100, 1));
    t.add(frame(0, 0));
    expect(t.sample(25)!.joints[0]).toBeCloseTo(0.25);
    expect(t.sample(25)!.root![0]).toBeCloseTo(0.25);
    t.add(frame(2000, 5));
    expect(t.sample(1000)).toBeNull();
    t.dropBefore(1500);
    expect(t.length).toBe(2);
  });
});
