/**
 * Shared contracts between modules. Change only with care: every module builds on these.
 *
 * ET MODEL SPACE (used everywhere outside src/pose and src/render internals):
 *   +X forward (the way the character faces), +Y character's LEFT, +Z up, right-handed, game units.
 *   A standing soldier's pelvis is near z = 10, feet near z = -24.
 *
 * MATRICES: 9 numbers, row-major, column vectors: out[r] = sum_c m[r*3+c] * v[c].
 *   Same as LocalMatrixTransformVector in ET:Legacy src/renderer/tr_animation_mdm.c.
 */
export type Vec3 = [number, number, number];

// ---------- game assets (src/assets, src/format) ----------

/** Read access to game files; names are pak-relative, looked up case-insensitively. */
export interface GameFiles {
  has(name: string): boolean;
  list(prefix: string): string[];
  read(name: string): Promise<Uint8Array>;
}

export interface BoneInfo {
  name: string; // e.g. "Bip01 L UpperArm"
  parent: number; // -1 for the root; always < own index
  torsoWeight: number;
  parentDist: number;
}

/**
 * World(model)-space pose of all bones. Rotations are NOT relative to the parent (MDX stores them absolute).
 * vertex = sum_w weight * (rot[bone] * offset + pos[bone])
 */
export interface SkeletonPose {
  rot: Float32Array; // 9 * boneCount
  pos: Float32Array; // 3 * boneCount
}

export interface Skeleton {
  bones: BoneInfo[];
  numFrames: number;
  /** Decodes one stock frame; writes to `out` when given. */
  sampleFrame(frame: number, out?: SkeletonPose): SkeletonPose;
}

export interface AnimationClip {
  name: string;
  firstFrame: number;
  length: number;
  loopFrames: number;
  fps: number;
}

// ---------- pose detection (src/pose) ----------

/** Joints every backend must provide. Names are from the PERSON's point of view (left = their left). */
export const JOINTS = [
  'nose', 'leftEye', 'rightEye', 'leftEar', 'rightEar',
  'leftShoulder', 'rightShoulder', 'leftElbow', 'rightElbow', 'leftWrist', 'rightWrist',
  'leftIndex', 'rightIndex', 'leftPinky', 'rightPinky', 'leftThumb', 'rightThumb',
  'leftHip', 'rightHip', 'leftKnee', 'rightKnee', 'leftAnkle', 'rightAnkle',
  'leftHeel', 'rightHeel', 'leftFootIndex', 'rightFootIndex',
] as const;
export type JointName = (typeof JOINTS)[number];
export const JOINT_INDEX = Object.fromEntries(JOINTS.map((n, i) => [n, i])) as Record<JointName, number>;

/**
 * One detected person at one time. 3D joints are metric and gravity-agnostic, in PERSON-CAMERA axes
 * already converted to the ET axis convention for someone facing the camera:
 *   +X towards the camera, +Y to the person's left when facing the camera (= image right), +Z up.
 * Origin: midpoint of the hips.
 */
export interface PoseFrame {
  timeMs: number;
  joints: Float32Array; // 3 * JOINTS.length, metres
  confidence: Float32Array; // JOINTS.length, 0..1
  /** Normalised image coordinates (0..1, y down) for the overlay: 2 * JOINTS.length. */
  image: Float32Array;
  /** Hip midpoint relative to the camera in the same axes, metres; null if the backend cannot tell. */
  root: Vec3 | null;
}

export type ProgressFn = (loadedBytes: number, totalBytes: number, label: string) => void;
export type FrameSource = HTMLVideoElement | HTMLImageElement | HTMLCanvasElement | ImageBitmap;

export interface PoseBackend {
  readonly id: 'mediapipe' | 'instanthmr';
  /** timeMs must increase between calls. Resolves null when nobody is visible. */
  detect(source: FrameSource, timeMs: number): Promise<PoseFrame | null>;
  /** Forget tracking state (new source or a seek). */
  reset(): void;
  dispose(): void;
}
