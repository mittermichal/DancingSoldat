import { existsSync, readFileSync } from 'node:fs';
import { unzipSync } from 'fflate';
import { AnimationMixer, Vector3 } from 'three';
import { BVHLoader } from 'three/examples/jsm/loaders/BVHLoader.js';
import { expect, it } from 'vitest';
import { takeToBvh } from '../src/export/bvh';
import { parseBvh } from '../src/export/bvh-import';
import { frameCount, motionPerformance, replay, type Take } from '../src/export/take';
import { parseMdx } from '../src/format/mdx';
import { PoseTrack } from '../src/retarget/track';
import type { PoseFrame, Vec3 } from '../src/types';

const PAK = 'local/pak0.pk3';
const DANCE = 'local/dance-mediapipe.json';

it.skipIf(!existsSync(PAK) || !existsSync(DANCE))('a real dance survives the trip through an independent BVH reader', () => {
  const name = 'animations/human/base/body.mdx';
  const sk = parseMdx(unzipSync(readFileSync(PAK), { filter: (f) => f.name === name })[name]!);
  const track = new PoseTrack();
  for (const f of (JSON.parse(readFileSync(DANCE, 'utf8')) as { timeMs: number; joints: number[]; confidence: number[]; image: number[]; root: Vec3 | null }[]).filter(Boolean)) {
    track.add({ ...f, joints: new Float32Array(f.joints), confidence: new Float32Array(f.confidence), image: new Float32Array(f.image) } as PoseFrame);
  }
  const startMs = track.first()!.timeMs;
  const take: Take = { name: 'd', track, startMs, durationMs: 10000, source: null };
  const settings = { mirror: false, rootMotion: true, cameraPitch: 0 };
  const info = { video: { name: 'Tänzer 1.webm', bytes: 123, seconds: 27.7 }, start: 3.25, mirror: false };
  const fit = (_: unknown, f: PoseFrame): Vec3 | null => (f.timeMs > startMs + 5000 ? null : [-150, 5, f.timeMs / 1000]);
  const text = takeToBvh(take, sk, settings, 30, { info, fit });
  expect(parseBvh(takeToBvh(take, sk, settings, 30), sk).sync).toBeNull();
  const { skeleton, clip } = new BVHLoader().parse(text);
  const motion = parseBvh(text, sk);
  expect(motion.durationSeconds).toBeCloseTo(10, 3);
  const part = motionPerformance(motion, 3, 5, 9, null)!;
  expect([part.startMs, frameCount(part, 30), [...part.poses(30)].length]).toEqual([5000, 120, 120]);
  expect(frameCount(motionPerformance(motion, 3, 0, Infinity, null)!, 30)).toBe(300);
  expect(motionPerformance(motion, 3, 20, 30, null)).toBeNull();
  expect(motion.sync).toMatchObject(info);
  expect(motion.sample(2)!.filmed).not.toBeNull();
  expect(motion.sample(8)!.filmed).toBeNull();
  expect(motion.sample(-0.1)).toBeNull();
  expect(motion.sample(10.1)).toBeNull();
  let ownPos = 0;
  let ownRot = 0;
  expect(skeleton.bones.filter((b) => b.name.startsWith('Bip01')).length).toBe(53);
  const root = skeleton.bones[0]!;
  const mixer = new AnimationMixer(root);
  mixer.clipAction(clip).play();
  let worst = 0;
  let checked = 0;
  for (const { index, pose, offset } of replay(take, sk, settings, 30)) {
    if (index % 10 || index > 290) continue;
    const own = motion.sample(index / 30)!.pose;
    own.pos.forEach((v, k) => (ownPos = Math.max(ownPos, Math.abs(v - pose.pos[k]! - offset[k % 3]!))));
    own.rot.forEach((v, k) => (ownRot = Math.max(ownRot, Math.abs(v - pose.rot[k]!))));
    mixer.setTime(index / 30);
    root.updateMatrixWorld(true);
    sk.bones.forEach((b, i) => {
      const got = skeleton.bones.find((x) => x.name === b.name.replace(/ /g, '_'))!.getWorldPosition(new Vector3());
      const [x, y, z] = [0, 1, 2].map((k) => pose.pos[i * 3 + k]! + offset[k]!) as Vec3;
      worst = Math.max(worst, got.distanceTo(new Vector3(y, z + 24, x).multiplyScalar(2.7)));
    });
    checked++;
  }
  expect(checked).toBeGreaterThan(20);
  expect(worst).toBeLessThan(0.1); // centimetres
  expect(ownPos).toBeLessThan(0.02);
  expect(ownRot).toBeLessThan(0.001);
  expect(() => parseBvh(text.replaceAll('Bip01_', 'mixamorig:'), sk)).toThrow(/different skeleton/);
});
