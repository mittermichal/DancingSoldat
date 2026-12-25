import { JOINT_INDEX, JOINTS, type FrameSource, type PoseBackend, type PoseFrame, type ProgressFn } from '../types';
import { cameraToPose, toHipCentred } from './coords';
import { sourceSize } from './frame-source';
import {
  BODY_POINTS, boxFromPoints, cropInput, INPUT_SIZE, isUsableBox, MHR_INDEX, reprojectionError, type Box,
} from './hmr-geometry';
import { createLandmarker, landmarksToFrame } from './mediapipe';
import { BACKEND_MODELS, getModels } from './model-store';

/**
 * Reprojection error from which a result starts to look bad, and from which it is worthless. On dancing about 1 frame in
 * 100 fails on its own although its neighbours are fine; such frames are returned with low confidence.
 */
const ERROR_SUSPECT = 0.012;
const ERROR_USELESS = 0.025;
/** MediaPipe checks this often that the tracked box still holds a person, ms. */
const CHECK_EVERY = 1000;
const RECHECK_AFTER = 200;

export async function isWebGpuAvailable(): Promise<boolean> {
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
    return !!gpu && (await gpu.requestAdapter()) !== null;
  } catch {
    return false;
  }
}

async function loadSessions(netData: Uint8Array, bodyData: Uint8Array) {
  const ort = await import('onnxruntime-web/webgpu');
  ort.env.logLevel = 'error'; // it warns about shape operators running on the CPU, which is intended
  const net = await ort.InferenceSession.create(netData, {
    executionProviders: ['webgpu'],
    // these two go straight into the body model
    preferredOutputLocation: { mhr_params: 'gpu-buffer', shape_params: 'gpu-buffer' },
  });
  try {
    return { ort, net, body: await ort.InferenceSession.create(bodyData, { executionProviders: ['webgpu'] }) };
  } catch (e) {
    await net.release();
    throw e;
  }
}

/** Await each detect() before the next: calls that overlap are queued with a copy of the picture and fall behind. */
export async function createInstantHmrBackend(opts: { onProgress?: ProgressFn } = {}): Promise<PoseBackend> {
  const [detectorData, netData, bodyData] = await getModels(BACKEND_MODELS.instanthmr, opts.onProgress);
  const { ort, net, body } = await loadSessions(netData!, bodyData!);
  const detector = await createLandmarker(detectorData!, 'IMAGE').catch(async (e) => {
    await Promise.all([net.release(), body.release()]);
    throw e;
  });
  const crop = new OffscreenCanvas(INPUT_SIZE, INPUT_SIZE);
  const cropCtx = crop.getContext('2d', { willReadFrequently: false })!;
  const pixels = new Uint8Array(INPUT_SIZE * INPUT_SIZE * 3);

  let box: Box | null = null;
  let lastTime = -Infinity;
  let suspect = false;
  let misses = 0;
  let checkAt = -Infinity;
  let generation = 0; // changes on reset(), so that a call in flight does not bring the old box back
  let queue: Promise<unknown> = Promise.resolve();
  let running = 0;
  let disposed = false;

  function forget(): void {
    box = null;
    suspect = false;
    misses = 0;
  }

  function findPerson(source: FrameSource, width: number, height: number): Box | null {
    const found = landmarksToFrame(detector.detect(source), 0, width, height);
    if (!found) return null;
    const px = found.image.map((v, i) => v * (i % 2 ? height : width));
    const b = boxFromPoints(px, JOINTS.keys(), width, height);
    return isUsableBox(b, width, height) ? b : null;
  }

  /** Sets `box` for this frame, or null when nobody is there. */
  function track(source: FrameSource, timeMs: number, width: number, height: number): void {
    if (box && !suspect && timeMs < checkAt) return;
    const found = findPerson(source, width, height);
    if (!box || suspect) {
      forget();
      box = found;
      checkAt = timeMs + CHECK_EVERY;
    } else if (found) {
      // Somebody is there and the tracking looks fine: keep it, even if MediaPipe picked another person or a reflection.
      misses = 0;
      checkAt = timeMs + CHECK_EVERY;
    } else if (++misses >= 2) {
      forget();
    } else {
      checkAt = timeMs + RECHECK_AFTER;
    }
  }

  function readCrop(source: FrameSource, square: [number, number, number, number]): void {
    cropCtx.fillStyle = '#000';
    cropCtx.fillRect(0, 0, INPUT_SIZE, INPUT_SIZE);
    cropCtx.imageSmoothingQuality = 'low'; // bilinear, as in training
    cropCtx.drawImage(source, ...square, 0, 0, INPUT_SIZE, INPUT_SIZE);
    const rgba = cropCtx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;
    for (let i = 0, o = 0; i < rgba.length; i += 4) {
      pixels[o++] = rgba[i]!;
      pixels[o++] = rgba[i + 1]!;
      pixels[o++] = rgba[i + 2]!;
    }
  }

  // Everything up to the first await uses `source`, so a playing video cannot change in between.
  async function process(source: FrameSource, timeMs: number, width: number, height: number): Promise<PoseFrame | null> {
    if (disposed) return null;
    if (timeMs <= lastTime) forget();
    lastTime = timeMs;
    track(source, timeMs, width, height);
    const used = box;
    if (!used) return null;
    const startedIn = generation;
    const input = cropInput(used, width, height);
    readCrop(source, input.square);

    const out = await net.run({
      image: new ort.Tensor('uint8', pixels, [1, INPUT_SIZE, INPUT_SIZE, 3]),
      cliff_cond: new ort.Tensor('float32', input.cliff, [1, 3]),
      crop_box: new ort.Tensor('float32', input.cropBox, [1, 4]),
      cam: new ort.Tensor('float32', input.cam, [1, 3]),
    });
    let joints3d: Float32Array;
    try {
      // The vertices are computed inside the graph anyway, but not asking for them saves reading them back.
      const result = await body.run({ mhr_params: out.mhr_params!, shape_params: out.shape_params! }, ['joints_3d']);
      joints3d = result.joints_3d!.data as Float32Array;
    } finally {
      out.mhr_params!.dispose();
      out.shape_params!.dispose();
    }
    const joints2d = out.joints_2d!.data as Float32Array;
    const trans = out.cam_trans!.data as Float32Array;

    const error = reprojectionError(joints3d, trans, joints2d, used, width, height);
    const next = boxFromPoints(joints2d, BODY_POINTS, width, height);
    if (!Number.isFinite(error) || !isUsableBox(next, width, height)) {
      if (startedIn === generation) forget();
      return null;
    }
    if (startedIn === generation) {
      suspect = error > ERROR_SUSPECT;
      // A bad result has a bad box; the next frame looks for the person again.
      if (!suspect) box = next;
    }
    return toPoseFrame(timeMs, joints3d, joints2d, trans, error, width, height);
  }

  return {
    id: 'instanthmr',
    detect(source, timeMs) {
      if (disposed) return Promise.reject(new Error('InstantHMR backend is disposed'));
      const [width, height] = sourceSize(source);
      if (!width || !height) return Promise.resolve(null);
      let input: FrameSource = source;
      if (running > 0) {
        // The previous call is not done and this one needs its box: keep the picture until then.
        const copy = document.createElement('canvas');
        copy.width = width;
        copy.height = height;
        copy.getContext('2d')!.drawImage(source, 0, 0, width, height);
        input = copy;
      }
      const run = () => process(input, timeMs, width, height);
      const result = running++ > 0 ? queue.then(run) : run();
      queue = result.then(
        () => void running--,
        () => void running--,
      );
      return result;
    },
    reset() {
      generation++;
      lastTime = -Infinity;
      forget();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      void queue.then(async () => {
        detector.close();
        await Promise.all([net.release(), body.release()]);
      });
    },
  };
}

function toPoseFrame(
  timeMs: number, joints3d: Float32Array, joints2d: Float32Array, trans: Float32Array, error: number, width: number, height: number,
): PoseFrame {
  const n = JOINTS.length;
  const cam = new Float32Array(n * 3);
  const image = new Float32Array(n * 2);
  const confidence = new Float32Array(n);
  // The model rates nothing itself. This is a guess: how well 2D and 3D agree, and whether the joint is in the picture.
  const quality = Math.min(1, Math.max(0.1, (ERROR_USELESS - error) / (ERROR_USELESS - ERROR_SUSPECT)));
  MHR_INDEX.forEach((from, i) => {
    cam.set(joints3d.subarray(from * 3, from * 3 + 3), i * 3);
    const x = joints2d[from * 2]! / width;
    const y = joints2d[from * 2 + 1]! / height;
    image.set([x, y], i * 2);
    confidence[i] = quality * (x >= 0 && x <= 1 && y >= 0 && y <= 1 ? 1 : 0.4);
  });
  const { joints, hip } = toHipCentred(cam, JOINT_INDEX.leftHip, JOINT_INDEX.rightHip);
  return { timeMs, joints, confidence, image, root: cameraToPose(trans[0]! + hip[0], trans[1]! + hip[1], trans[2]! + hip[2]) };
}
