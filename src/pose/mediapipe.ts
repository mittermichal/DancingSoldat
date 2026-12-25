import type { PoseLandmarker, PoseLandmarkerResult } from '@mediapipe/tasks-vision';
import wasmLoaderPath from '@mediapipe/tasks-vision/wasm/vision_wasm_internal.js?url';
import wasmBinaryPath from '@mediapipe/tasks-vision/wasm/vision_wasm_internal.wasm?url';
import { JOINTS, type FrameSource, type JointName, type PoseBackend, type PoseFrame, type ProgressFn } from '../types';
import { cameraToPose, solveTranslation, toHipCentred } from './coords';
import { sourceSize } from './frame-source';
import { getModel, MODELS } from './model-store';

/** Index of each joint in MediaPipe's 33 landmarks. */
const LANDMARK: Record<JointName, number> = {
  nose: 0, leftEye: 2, rightEye: 5, leftEar: 7, rightEar: 8,
  leftShoulder: 11, rightShoulder: 12, leftElbow: 13, rightElbow: 14, leftWrist: 15, rightWrist: 16,
  leftPinky: 17, rightPinky: 18, leftIndex: 19, rightIndex: 20, leftThumb: 21, rightThumb: 22,
  leftHip: 23, rightHip: 24, leftKnee: 25, rightKnee: 26, leftAnkle: 27, rightAnkle: 28,
  leftHeel: 29, rightHeel: 30, leftFootIndex: 31, rightFootIndex: 32,
};
const LANDMARKS = JOINTS.map((name) => LANDMARK[name]);
/** Large joints only: hands and face add noise to the distance estimate. */
const ROOT_JOINTS = new Set<JointName>([
  'leftShoulder', 'rightShoulder', 'leftElbow', 'rightElbow', 'leftHip', 'rightHip',
  'leftKnee', 'rightKnee', 'leftAnkle', 'rightAnkle',
]);

/** Converts one MediaPipe result; `width`/`height` are the image size in pixels. */
export function landmarksToFrame(
  result: Pick<PoseLandmarkerResult, 'landmarks' | 'worldLandmarks'>, timeMs: number, width: number, height: number,
): PoseFrame | null {
  const image2d = result.landmarks[0];
  const world = result.worldLandmarks[0];
  if (!image2d || !world) return null;
  const n = JOINTS.length;
  const cam = new Float32Array(n * 3);
  const px = new Float32Array(n * 2);
  const image = new Float32Array(n * 2);
  const confidence = new Float32Array(n);
  const weights = new Float32Array(n);
  JOINTS.forEach((name, i) => {
    const p = image2d[LANDMARKS[i]!]!;
    const q = world[LANDMARKS[i]!]!;
    cam.set([q.x, q.y, q.z], i * 3);
    image.set([p.x, p.y], i * 2);
    px.set([p.x * width, p.y * height], i * 2);
    confidence[i] = p.visibility ?? 0;
    if (ROOT_JOINTS.has(name)) weights[i] = confidence[i]! ** 2;
  });
  const { joints, hip } = toHipCentred(cam, JOINTS.indexOf('leftHip'), JOINTS.indexOf('rightHip'));
  const t = solveTranslation(cam, px, weights, width, height);
  const root = t && cameraToPose(t[0] + hip[0], t[1] + hip[1], t[2] + hip[2]);
  return { timeMs, joints, confidence, image, root };
}

function blankCanvas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  c.getContext('2d')!.fillRect(0, 0, 256, 256);
  return c;
}

/** Creates a landmarker on the GPU, or on the CPU if the GPU does not work. */
export async function createLandmarker(model: Uint8Array, runningMode: 'IMAGE' | 'VIDEO'): Promise<PoseLandmarker> {
  const { PoseLandmarker } = await import('@mediapipe/tasks-vision');
  const create = async (delegate: 'GPU' | 'CPU') => {
    const landmarker = await PoseLandmarker.createFromOptions(
      { wasmLoaderPath, wasmBinaryPath },
      { baseOptions: { modelAssetBuffer: model, delegate }, runningMode, numPoses: 1 },
    );
    try {
      // GPU trouble can show up only on first use; this also compiles the shaders.
      if (runningMode === 'VIDEO') landmarker.detectForVideo(blankCanvas(), 0);
      else landmarker.detect(blankCanvas());
      return landmarker;
    } catch (e) {
      landmarker.close();
      throw e;
    }
  };
  try {
    return await create('GPU');
  } catch (e) {
    console.warn('MediaPipe: GPU not usable, falling back to the CPU.', e);
    return create('CPU');
  }
}

export async function createMediaPipeBackend(opts: { onProgress?: ProgressFn } = {}): Promise<PoseBackend> {
  const landmarker = await createLandmarker(await getModel(MODELS.poseLandmarkerHeavy, opts.onProgress), 'VIDEO');
  const blank = blankCanvas();
  /** MediaPipe's own clock: it must never go back, not even after a seek. */
  let clock = 1;
  let lastTime: number | null = null;
  let tracking = false;
  let disposed = false;

  return {
    id: 'mediapipe',
    async detect(source: FrameSource, timeMs: number): Promise<PoseFrame | null> {
      if (disposed) throw new Error('MediaPipe backend is disposed');
      const [width, height] = sourceSize(source);
      if (!width || !height) return null;
      const step = lastTime === null ? 0 : timeMs - lastTime;
      if (tracking && (lastTime === null || step <= 0)) {
        // An empty picture makes it drop the tracked person and its internal smoothing.
        clock += 1000;
        landmarker.detectForVideo(blank, clock);
      }
      clock += Math.min(Math.max(step, 1), 1000);
      lastTime = timeMs;
      const frame = landmarksToFrame(landmarker.detectForVideo(source, clock), timeMs, width, height);
      tracking = frame !== null;
      return frame;
    },
    reset() {
      lastTime = null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      landmarker.close();
    },
  };
}
