import { describe, expect, it } from 'vitest';
import { JOINT_INDEX, JOINTS, type PoseFrame, type Vec3 } from '../src/types';
import { PoseSmoother } from '../src/pose/filter';

const N = JOINTS.length;
function frame(timeMs: number, x: number, confidence = 1, root: Vec3 | null = [-3, 0, 0]): PoseFrame {
  return {
    timeMs, root, joints: new Float32Array(N * 3).fill(x), confidence: new Float32Array(N).fill(confidence),
    image: new Float32Array(N * 2).fill(0.5),
  };
}
/** Repeatable noise in -1..1. */
const noise = (i: number) => ((Math.sin(i * 12.9898) * 43758.5453) % 1);
const spread = (a: number[]) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);

describe('PoseSmoother', () => {
  it('passes the first frame through and leaves its input alone', () => {
    const f = frame(0, 0.4);
    const out = new PoseSmoother().push(f);
    expect(out.joints[0]).toBeCloseTo(0.4);
    expect(out.root).toEqual([-3, 0, 0]);
    expect(out.joints).not.toBe(f.joints);
  });

  it('removes most jitter of a still person', () => {
    const s = new PoseSmoother();
    const raw: number[] = [];
    const smooth: number[] = [];
    for (let i = 0; i < 200; i++) {
      const v = noise(i) * 0.01;
      const out = s.push(frame(i * 33.3, v)).joints[0]!;
      if (i > 20) (raw.push(v), smooth.push(out));
    }
    expect(spread(smooth)).toBeLessThan(spread(raw) * 0.55);
  });

  it('lags less than a frame on a fast arm swing', () => {
    const s = new PoseSmoother();
    let worst = 0;
    const [amplitude, omega] = [0.3, 2 * Math.PI * 1.5]; // 1.5 swings a second, 2.8 m/s per axis
    for (let i = 0; i < 90; i++) {
      const t = i / 30;
      const out = s.push(frame(t * 1000, amplitude * Math.sin(omega * t))).joints[0]!;
      if (i > 10) worst = Math.max(worst, Math.abs(out - amplitude * Math.sin(omega * t)));
    }
    expect(worst).toBeLessThan((amplitude * omega) / 30);
  });

  it('holds joints of low confidence for a moment, then follows slowly', () => {
    const s = new PoseSmoother();
    for (let i = 0; i < 10; i++) s.push(frame(i * 33, 0));
    let t = 10 * 33;
    expect(s.push(frame(t, 1, 0.05)).joints[0]).toBe(0);
    let out = 0;
    for (let i = 0; i < 40; i++) out = s.push(frame((t += 33), 1, 0.05)).joints[0]!;
    expect(out).toBeGreaterThan(0.3);
  });

  it('holds the root too while the hips are uncertain', () => {
    const s = new PoseSmoother();
    s.push(frame(0, 0));
    expect(s.push(frame(33, 0, 0.1, [-6, 2, 0])).root).toEqual([-3, 0, 0]);
  });

  it('waits one frame before believing that front and back swapped', () => {
    const turned = (t: number, side: number) => {
      const f = frame(t, 0);
      for (const [j, y] of [['leftShoulder', 0.2], ['rightShoulder', -0.2], ['leftHip', 0.1], ['rightHip', -0.1]] as const) {
        f.joints[JOINT_INDEX[j] * 3 + 1] = y * side;
      }
      return f;
    };
    const y = JOINT_INDEX.leftShoulder * 3 + 1;
    const s = new PoseSmoother();
    s.push(turned(0, 1));
    expect(s.push(turned(33, -1)).joints[y]).toBeCloseTo(0.2);
    expect(s.push(turned(66, 1)).joints[y]).toBeCloseTo(0.2);
    s.push(turned(100, -1));
    let out = 0;
    for (let t = 133; t < 500; t += 33) out = s.push(turned(t, -1)).joints[y]!;
    expect(out).toBeLessThan(-0.15); // it lasted, so it is real
  });

  it('survives invalid numbers', () => {
    const s = new PoseSmoother();
    s.push(frame(0, 0.2));
    const out = s.push(frame(33, NaN, 1, [NaN, 0, 0]));
    expect(out.joints[0]).toBeCloseTo(0.2);
    expect(out.root).toEqual([-3, 0, 0]);
  });

  it('gives the same result for the same motion at uneven times', () => {
    const run = (times: number[]) => {
      const s = new PoseSmoother();
      return times.map((t) => s.push(frame(t, t / 1000)).joints[0]!).at(-1)!;
    };
    const even = run(Array.from({ length: 61 }, (_, i) => i * 33));
    const uneven = run([...Array.from({ length: 60 }, (_, i) => i * 33 + (i % 2) * 14), 60 * 33]);
    expect(Math.abs(even - uneven)).toBeLessThan(0.02);
  });

  it('repeats its output when the time does not advance', () => {
    const s = new PoseSmoother();
    s.push(frame(0, 0));
    const a = s.push(frame(33, 0.1)).joints[0];
    expect(s.push(frame(33, 0.9)).joints[0]).toBe(a);
  });

  it('starts over after a long gap and when time goes back', () => {
    const s = new PoseSmoother();
    s.push(frame(1000, 0));
    expect(s.push(frame(3000, 1)).joints[0]).toBe(1);
    expect(s.push(frame(100, 0.5)).joints[0]).toBe(0.5);
  });

  it('keeps the root briefly when it is missing', () => {
    const s = new PoseSmoother();
    s.push(frame(0, 0));
    expect(s.push(frame(100, 0, 1, null)).root).toEqual([-3, 0, 0]);
    s.push(frame(300, 0, 1, null));
    expect(s.push(frame(500, 0, 1, null)).root).toBeNull();
  });
});
