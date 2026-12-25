import { expect, it } from 'vitest';
import { chooseWindow, fromWindow, neighbours, OUTLINE_FPS, packOutline } from '../src/pose/dancer';
import { assumedFocal } from '../src/pose/coords';
import { JOINTS, type PoseFrame } from '../src/types';
import { frameTimes } from '../src/pose/clip-reader';

it('uses the outlines on both sides of every frame', () => {
  const outlines = frameTimes(OUTLINE_FPS, 270.9, 281);
  for (const t of frameTimes(30, 270.9, 281)) {
    const [a, b] = neighbours(t, 270.9, outlines.length);
    if (t >= outlines[0]! && t <= outlines.at(-1)!) {
      expect(outlines[a]!).toBeLessThanOrEqual(t + 1e-6);
      expect(outlines[b]!).toBeGreaterThanOrEqual(t - 1e-6);
    }
    expect(b - a).toBeLessThanOrEqual(1);
  }
});

it('packs outlines and tells when nobody is there', () => {
  const logits = new Float32Array(65536).fill(-3);
  expect(packOutline(logits)).toBeNull();
  logits[1234] = 0.5;
  expect(packOutline(logits)![1234 >> 3]).toBe(1 << (1234 & 7));
});

it('zooms in only on small dancers and keeps still while they fit', () => {
  const size: [number, number] = [1920, 1080];
  expect(chooseWindow({ left: 600, top: 100, width: 500, height: 900 }, size, null).width).toBe(1920);
  const small = chooseWindow({ left: 10, top: 500, width: 120, height: 200 }, size, null);
  expect(small).toEqual({ left: 0, top: 420, width: 360, height: 360 });
  expect(chooseWindow({ left: 60, top: 520, width: 130, height: 190 }, size, small)).toBe(small);
  expect(chooseWindow({ left: 400, top: 520, width: 130, height: 190 }, size, small)).not.toBe(small);
});

it('places a pose from a zoomed picture where it belongs in the whole one', () => {
  const [w, h] = [1920, 1080];
  const window = { left: 700, top: 300, width: 400, height: 400 };
  const root = [-9, 0.4, -0.3];
  const n = JOINTS.length;
  const pose: PoseFrame = { timeMs: 0, joints: new Float32Array(n * 3), confidence: new Float32Array(n).fill(0.9), image: new Float32Array(n * 2), root: null };
  for (let i = 0; i < n; i++) {
    const p = [Math.sin(i) * 0.3, Math.cos(i * 2) * 0.5, Math.sin(i * 3) * 0.8];
    pose.joints.set(p, i * 3);
    const depth = -(p[0]! + root[0]!);
    pose.image[i * 2] = (w / 2 + (assumedFocal(w, h) * (p[1]! + root[1]!)) / depth - window.left) / window.width;
    pose.image[i * 2 + 1] = (h / 2 - (assumedFocal(w, h) * (p[2]! + root[2]!)) / depth - window.top) / window.height;
  }
  fromWindow(pose, window, [w, h]).root!.forEach((v, k) => expect(v).toBeCloseTo(root[k]!, 1));
});
