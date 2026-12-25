import { describe, expect, it } from 'vitest';
import { JOINT_INDEX, JOINTS } from '../src/types';
import { assumedFocal, cameraToPose, solveTranslation, toHipCentred } from '../src/pose/coords';
import {
  BODY_POINTS, boxFromPoints, cropInput, isUsableBox, MHR_INDEX, MHR_JOINTS, reprojectionError,
} from '../src/pose/hmr-geometry';
import { landmarksToFrame } from '../src/pose/mediapipe';

describe('axes', () => {
  it('maps camera axes (x right, y down, z away) to pose axes (x to camera, y right, z up)', () => {
    expect(cameraToPose(1, 2, 3)).toEqual([-3, 1, -2]);
    const det = (a: number[], b: number[], c: number[]) =>
      a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) - a[1]! * (b[0]! * c[2]! - b[2]! * c[0]!) + a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!);
    expect(det(cameraToPose(1, 0, 0), cameraToPose(0, 1, 0), cameraToPose(0, 0, 1))).toBe(1); // a rotation, not a mirror
  });

  it('puts the origin between the hips', () => {
    const { joints, hip } = toHipCentred([1, 1, 5, 3, 1, 5, 2, 0, 4], 0, 1);
    expect(hip).toEqual([2, 1, 5]);
    expect(Array.from(joints)).toEqual([-0, -1, -0, -0, 1, -0, 1, 0, 1]);
  });
});

describe('solveTranslation', () => {
  const [w, h] = [1280, 720];
  const cam = [-0.2, -0.5, 0.1, 0.2, -0.5, -0.1, -0.1, 0, 0, 0.1, 0, 0, -0.15, 0.8, 0.2, 0.2, 0.75, -0.1];
  const t = [0.4, -0.1, 3.5];
  const project = () => {
    const f = assumedFocal(w, h);
    return Array.from({ length: cam.length / 3 }, (_, i) => {
      const z = cam[i * 3 + 2]! + t[2]!;
      return [w / 2 + (f * (cam[i * 3]! + t[0]!)) / z, h / 2 + (f * (cam[i * 3 + 1]! + t[1]!)) / z];
    }).flat();
  };
  it('recovers the position of a projected body', () => {
    const got = solveTranslation(cam, project(), new Array(6).fill(1), w, h)!;
    got.forEach((v, k) => expect(v).toBeCloseTo(t[k]!, 6));
  });
  it('ignores points without weight', () => {
    const px = project();
    px[0] = 9999;
    const got = solveTranslation(cam, px, [0, 1, 1, 1, 1, 1], w, h)!;
    got.forEach((v, k) => expect(v).toBeCloseTo(t[k]!, 6));
  });
  it('gives null when nothing determines the distance', () => {
    expect(solveTranslation(cam, project(), new Array(6).fill(0), w, h)).toBeNull();
    expect(solveTranslation(cam, new Array(12).fill(300), new Array(6).fill(1), w, h)).toBeNull();
  });
});

describe('landmarksToFrame', () => {
  it('reads the MediaPipe landmarks by meaning', () => {
    const point = { x: 0, y: 0, z: 0, visibility: 0.9 };
    const world = Array.from({ length: 33 }, () => ({ ...point }));
    const image = Array.from({ length: 33 }, () => ({ ...point, x: 0.5, y: 0.5 }));
    world[11] = { x: 0.2, y: -0.5, z: -0.1, visibility: 0.9 }; // left shoulder of someone facing the camera
    image[11] = { x: 0.6, y: 0.3, z: 0, visibility: 0.7 };
    const f = landmarksToFrame({ landmarks: [image], worldLandmarks: [world] }, 40, 1000, 500)!;
    const i = JOINT_INDEX.leftShoulder;
    [0.1, 0.2, 0.5].forEach((v, k) => expect(f.joints[i * 3 + k]).toBeCloseTo(v));
    expect(f.image[i * 2]).toBeCloseTo(0.6);
    expect(f.confidence[i]).toBeCloseTo(0.7);
    expect(f.timeMs).toBe(40);
    expect(landmarksToFrame({ landmarks: [], worldLandmarks: [] }, 0, 10, 10)).toBeNull();
  });
});

describe('InstantHMR geometry', () => {
  it('has the upstream joint order', () => {
    expect(MHR_JOINTS).toHaveLength(70);
    expect(MHR_JOINTS[41]).toBe('right_wrist');
    expect(MHR_JOINTS[62]).toBe('left_wrist');
    expect(MHR_JOINTS[49]).toBe('left_index_third_joint');
    expect(MHR_JOINTS[69]).toBe('neck');
    expect(BODY_POINTS).toHaveLength(30); // BODY_KEYPOINTS in pipeline.py
    expect(MHR_INDEX).toHaveLength(JOINTS.length);
    expect(MHR_INDEX).not.toContain(-1);
    expect(new Set(MHR_INDEX).size).toBe(JOINTS.length);
  });

  it('builds the inputs like _crop in inference.py', () => {
    // size = 400 * 0.9 = 360, side = 432, centre (500, 300)
    const c = cropInput([400, 100, 600, 500], 1280, 720);
    expect(c.square).toEqual([284, 84, 432, 432]);
    const f = 1.05 * Math.hypot(1280, 720);
    expect(c.cliff[0]).toBeCloseTo(Math.atan(-140 / f));
    expect(c.cliff[1]).toBeCloseTo(Math.atan(-60 / f));
    expect(c.cliff[2]).toBeCloseTo(360 / f);
    expect(Array.from(c.cam)).toEqual([Math.fround(f), 640, 360]);
  });

  it('pads keypoint boxes by 15 % per side', () => {
    const b = boxFromPoints([400, 200, 600, 400], [0, 1], 1280, 720);
    [370, 170, 630, 430].forEach((v, k) => expect(b[k]).toBeCloseTo(v));
  });

  it('judges boxes', () => {
    expect(isUsableBox([100, 100, 300, 600], 1280, 720)).toBe(true);
    expect(isUsableBox([-300, 100, -10, 600], 1280, 720)).toBe(false);
  });

  it('measures zero error for a consistent body', () => {
    const j3 = new Float32Array(210);
    const j2 = new Float32Array(140);
    for (let i = 0; i < 70; i++) j2.set([640, 360], i * 2);
    expect(reprojectionError(j3, [0, 0, 4], j2, [0, 0, 100, 100], 1280, 720)).toBe(0);
    expect(reprojectionError(j3, [0, 0, 4], j2.map((v) => v + 10), [0, 0, 100, 100], 1280, 720)).toBeCloseTo(Math.SQRT2 / 10);
  });
});
