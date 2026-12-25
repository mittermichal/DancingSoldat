/**
 * Crop geometry and joint names of InstantHMR's "fit" graphs, following `_estimate_fit` and `_crop` in
 * instanthmr/inference.py and `keypoint_box` in pipeline.py (github.com/Naturalpad-studio/InstantHMR, Apache-2.0).
 * The model file says: image_size 288, cliff_focal true, crops 1, crop_scales 0.9.
 */
import { JOINTS, type JointName } from '../types';
import { assumedFocal } from './coords';

export const INPUT_SIZE = 288;
const CROP_SCALE = 0.9;
const CROP_EXPAND = 1.2;
/** A person box in the model's convention is the extent of the 2D keypoints plus this share of it on each side. */
const BOX_PAD = 0.15;
/** Upstream clips boxes to the frame at a detector's tighter size, then enlarges them by 1 / this. */
const DETECTOR_SIZE = 0.866;

/** x1, y1, x2, y2 in pixels. */
export type Box = [number, number, number, number];

export interface CropInput {
  /** The pixel square cut from the frame (may reach outside it): x, y, width, height. */
  square: [number, number, number, number];
  cliff: Float32Array;
  cropBox: Float32Array;
  cam: Float32Array;
}

export function cropInput(box: Box, width: number, height: number): CropInput {
  const f = assumedFocal(width, height);
  const cx = (box[0] + box[2]) / 2;
  const cy = (box[1] + box[3]) / 2;
  const size = Math.max(box[2] - box[0], box[3] - box[1]) * CROP_SCALE;
  const side = size * CROP_EXPAND;
  const x = Math.floor(cx - side / 2);
  const y = Math.floor(cy - side / 2);
  const square: CropInput['square'] = [x, y, Math.ceil(cx + side / 2) - x, Math.ceil(cy + side / 2) - y];
  return {
    square,
    cliff: Float32Array.of(Math.atan((cx - width / 2) / f), Math.atan((cy - height / 2) / f), size / f),
    cropBox: Float32Array.from(square),
    cam: Float32Array.of(f, width / 2, height / 2),
  };
}

/** Person box from 2D points in pixels; `use` lists the points that count. */
export function boxFromPoints(px: ArrayLike<number>, use: Iterable<number>, width: number, height: number): Box {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const i of use) {
    x1 = Math.min(x1, px[i * 2]!);
    x2 = Math.max(x2, px[i * 2]!);
    y1 = Math.min(y1, px[i * 2 + 1]!);
    y2 = Math.max(y2, px[i * 2 + 1]!);
  }
  const tight = (lo: number, hi: number, max: number): [number, number] => {
    const c = (lo + hi) / 2;
    const half = (hi - lo) * (0.5 + BOX_PAD) * DETECTOR_SIZE;
    const from = Math.max(0, c - half);
    const to = Math.min(max, c + half);
    const grow = ((to - from) * (1 / DETECTOR_SIZE - 1)) / 2;
    return [from - grow, to + grow];
  };
  const [left, right] = tight(x1, x2, width);
  const [top, bottom] = tight(y1, y2, height);
  return [left, top, right, bottom];
}

/** Whether a box is large enough, and enough inside the frame, to hold a visible person. */
export function isUsableBox(b: Box, width: number, height: number): boolean {
  const w = Math.min(b[2], width) - Math.max(b[0], 0);
  const h = Math.min(b[3], height) - Math.max(b[1], 0);
  return w > 8 && h > 8 && Math.max(w, h) > 0.06 * Math.max(width, height);
}

/**
 * Mean distance between the predicted 2D points and the projected 3D ones, as a share of the box size. It stays near
 * 0.004 on a person and grows several times when the crop shows none: the network itself has no "nobody here" output.
 */
export function reprojectionError(
  joints3d: ArrayLike<number>, trans: ArrayLike<number>, joints2d: ArrayLike<number>, box: Box, width: number, height: number,
): number {
  const f = assumedFocal(width, height);
  let sum = 0;
  for (const i of BODY_POINTS) {
    const z = joints3d[i * 3 + 2]! + trans[2]!;
    const x = (f * (joints3d[i * 3]! + trans[0]!)) / z + width / 2;
    const y = (f * (joints3d[i * 3 + 1]! + trans[1]!)) / z + height / 2;
    sum += Math.hypot(x - joints2d[i * 2]!, y - joints2d[i * 2 + 1]!);
  }
  return sum / BODY_POINTS.length / Math.max(box[2] - box[0], box[3] - box[1]);
}

const finger = (side: string, name: string) =>
  ['tip', 'first_joint', 'second_joint', 'third_joint'].map((part) => `${side}_${name}_${part}`);
const hand = (side: string) => ['thumb', 'index', 'middle', 'ring', 'pinky'].flatMap((name) => finger(side, name));

/** The 70 output joints (JOINT_NAMES in instanthmr/skeleton.py). */
export const MHR_JOINTS: readonly string[] = [
  'nose', 'left_eye', 'right_eye', 'left_ear', 'right_ear', 'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow',
  'left_hip', 'right_hip', 'left_knee', 'right_knee', 'left_ankle', 'right_ankle',
  'left_big_toe_tip', 'left_small_toe_tip', 'left_heel', 'right_big_toe_tip', 'right_small_toe_tip', 'right_heel',
  ...hand('right'), 'right_wrist', ...hand('left'), 'left_wrist',
  'left_olecranon', 'right_olecranon', 'left_cubital_fossa', 'right_cubital_fossa', 'left_acromion', 'right_acromion', 'neck',
];

/** Body points without the fingers, as upstream uses them for the person box. */
export const BODY_POINTS = MHR_JOINTS.flatMap((name, i) => (/thumb|index|middle|ring|pinky/.test(name) ? [] : [i]));

function mhrName(joint: JointName): string {
  const m = /^(left|right)(.+)$/.exec(joint);
  if (!m) return joint;
  const part = m[2]!.toLowerCase();
  // MediaPipe's hand points are knuckles; the "third" joint is the one next to the palm.
  if (part === 'index' || part === 'pinky') return `${m[1]}_${part}_third_joint`;
  if (part === 'thumb') return `${m[1]}_thumb_second_joint`;
  if (part === 'footindex') return `${m[1]}_big_toe_tip`;
  return `${m[1]}_${part}`;
}

/** For each of JOINTS, its index in MHR_JOINTS. */
export const MHR_INDEX: readonly number[] = JOINTS.map((joint) => MHR_JOINTS.indexOf(mhrName(joint)));
