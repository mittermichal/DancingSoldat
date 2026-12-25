import { createDancerTracker, MASK_SIZE, type Click, type DancerTracker } from './dancer-tracker';
import { toSpans, type Span } from '../ui/timeline';
import type { ClipReader } from './clip-reader';
import { cameraToPose, solveTranslation } from './coords';
import { createLandmarker, landmarksToFrame } from './mediapipe';
import { getModels, MODELS, TRACKER_MODELS } from './model-store';
import { JOINT_INDEX, type JointName, type PoseFrame, type ProgressFn } from '../types';

/** Outlines per second. In between, the two neighbouring outlines together cover the dancer. */
export const OUTLINE_FPS = 5;
/** Added around the outline, in mask pixels (1/256 of the picture), for movement between outlines. */
const MARGIN = 8;

/** Points that together mean the whole person and not a piece of clothing. */
const BODY: JointName[] = ['nose', 'leftShoulder', 'rightShoulder', 'leftHip', 'rightHip', 'leftKnee', 'rightKnee', 'leftAnkle', 'rightAnkle'];

const TORSO: JointName[] = ['leftShoulder', 'rightShoulder', 'leftHip', 'rightHip'];
/** Mask pixels a joint may be off the outline. */
const NEAR = 6;

type Landmarker = Awaited<ReturnType<typeof createLandmarker>>;

/** Looks for a person around a point, near ones first. Points 0..1 in the picture; empty when there is nobody there. */
function bodyAround(finder: Landmarker, picture: CanvasImageSource, size: [number, number], x: number, y: number): Click[] {
  const [w, h] = size;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 512;
  const ctx = canvas.getContext('2d')!;
  for (const part of [0.5, 0.9, 1.4]) {
    const side = part * h;
    const [left, top] = [x * w - side / 2, y * h - side / 2];
    ctx.fillStyle = '#777';
    ctx.fillRect(0, 0, 512, 512);
    ctx.drawImage(picture, (-left * 512) / side, (-top * 512) / side, (w * 512) / side, (h * 512) / side);
    const found = landmarksToFrame(finder.detect(canvas), 0, 512, 512);
    if (!found) continue;
    const points = BODY.map((name) => JOINT_INDEX[name])
      .filter((i) => found.confidence[i]! > 0.5)
      .map((i) => ({ x: (left + found.image[i * 2]! * side) / w, y: (top + found.image[i * 2 + 1]! * side) / h, on: true }))
      .filter((p) => p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1);
    const pad = 0.06;
    const reaches = (of: number[], at: number, extra: number): boolean => at > Math.min(...of) - extra && at < Math.max(...of) + extra;
    if (points.length >= 5 && reaches(points.map((p) => p.x), x, (pad * h) / w) && reaches(points.map((p) => p.y), y, pad)) return points;
  }
  return [];
}

/** One bit per mask pixel; null when the dancer is out of view. */
type Outline = Uint8Array | null;

export function packOutline(logits: Float32Array): Outline {
  const bits = new Uint8Array(logits.length >> 3);
  let any = false;
  logits.forEach((v, i) => {
    if (v <= 0) return;
    bits[i >> 3]! |= 1 << (i & 7);
    any = true;
  });
  return any ? bits : null;
}

const inside = (o: Outline | undefined, i: number): boolean => !!o && ((o[i >> 3]! >> (i & 7)) & 1) === 1;

/** The outlines just before and after a moment, given that number i belongs to from + (i + 0.5) / OUTLINE_FPS seconds. */
export function neighbours(seconds: number, from: number, count: number): [number, number] {
  const at = (seconds - from) * OUTLINE_FPS - 0.5;
  const clamp = (i: number): number => Math.min(count - 1, Math.max(0, i));
  return [clamp(Math.floor(at)), clamp(Math.ceil(at))];
}

/** Part of the picture given to the detection, pixels. */
export interface Window {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Zooms in on a dancer who is small in the picture: detection misses people who fill little of it. The window stays where
 * it is while it still fits, because the detection follows people from one picture to the next.
 */
export function chooseWindow(box: Window, size: [number, number], current: Window | null): Window {
  const [w, h] = size;
  const side = Math.max(box.width, box.height) * 1.8;
  if (side > h * 0.8) return { left: 0, top: 0, width: w, height: h };
  if (current && current.width < w && current.width < side * 1.6 && current.width > side * 0.65 &&
    box.left >= current.left && box.top >= current.top &&
    box.left + box.width <= current.left + current.width && box.top + box.height <= current.top + current.height) return current;
  const place = (centre: number, whole: number): number => Math.round(Math.min(whole - side, Math.max(0, centre - side / 2)));
  return { left: place(box.left + box.width / 2, w), top: place(box.top + box.height / 2, h), width: Math.round(side), height: Math.round(side) };
}

/** A pose found in a window, as if it had been found in the whole picture. */
export function fromWindow(pose: PoseFrame, window: Window, size: [number, number]): PoseFrame {
  const [w, h] = size;
  if (window.width === w && window.height === h) return pose;
  const n = pose.confidence.length;
  const image = new Float32Array(n * 2);
  const pixels = new Float32Array(n * 2);
  const camera = new Float32Array(n * 3);
  const weights = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    pixels[i * 2] = window.left + pose.image[i * 2]! * window.width;
    pixels[i * 2 + 1] = window.top + pose.image[i * 2 + 1]! * window.height;
    image[i * 2] = pixels[i * 2]! / w;
    image[i * 2 + 1] = pixels[i * 2 + 1]! / h;
    // back to camera axes: x right, y down, z away
    camera.set([pose.joints[i * 3 + 1]!, -pose.joints[i * 3 + 2]!, -pose.joints[i * 3]!], i * 3);
  }
  for (const name of [...BODY.slice(1), 'leftElbow', 'rightElbow'] as JointName[]) weights[JOINT_INDEX[name]] = pose.confidence[JOINT_INDEX[name]]! ** 2;
  const at = solveTranslation(camera, pixels, weights, w, h);
  return { ...pose, image, root: at && cameraToPose(at[0], at[1], at[2]) };
}

/** One chosen person in one video. */
export class Dancer {
  private readonly clicks = new Map<number, Click[]>();
  private outlines: Outline[] = [];
  private range: [number, number] | null = null;
  /** Set once outlines belong to a stretch of the video and not to a click. */
  private started: { from: number } | null = null;
  private shape = '';
  private window: Window | null = null;
  private size: [number, number] = [1, 1];
  /** The last picture from only() shows another part than the one before: the detection has to start afresh. */
  moved = false;
  /** The last click found no body, so the outline may be of something else. */
  guessed = false;
  private readonly mask = new OffscreenCanvas(MASK_SIZE, MASK_SIZE);
  private readonly wide = new OffscreenCanvas(MASK_SIZE, MASK_SIZE);
  private readonly output = document.createElement('canvas');
  private readonly cutout = document.createElement('canvas');
  private readonly small = document.createElement('canvas');

  private constructor(private readonly tracker: DancerTracker, private readonly finder: Landmarker) {}

  static async load(onProgress?: ProgressFn): Promise<Dancer> {
    const [vision, decoder, attention, encoder, people] = await getModels([...TRACKER_MODELS, MODELS.poseLandmarkerHeavy], onProgress);
    const tracker = await createDancerTracker({ vision: vision!, decoder: decoder!, attention: attention!, encoder: encoder! });
    try {
      return new Dancer(tracker, await createLandmarker(people!, 'IMAGE'));
    } catch (e) {
      await tracker.unload();
      throw e;
    }
  }

  /** Moments that were clicked, seconds. */
  get moments(): number[] {
    return [...this.clicks.keys()].map((m) => m / 100);
  }

  /** When the dancer was in view, as far as was looked. */
  presence(): Span[] {
    if (!this.started) return [];
    return toSpans(this.outlines.map((o, i) => ({ time: this.started!.from + (i + 0.5) / OUTLINE_FPS, level: o ? 'good' : 'missing' })), 1 / OUTLINE_FPS);
  }

  get chosen(): boolean {
    return this.clicks.size > 0;
  }

  /** A click on the highlighted part takes it away, anywhere else adds it. Returns the highlight, null if nothing is left. */
  async click(picture: CanvasImageSource, size: [number, number], seconds: number, x: number, y: number): Promise<OffscreenCanvas | null> {
    const moment = Math.round(seconds * 100);
    const before = this.clicks.get(moment) ?? [];
    const pixel = Math.floor(y * MASK_SIZE) * MASK_SIZE + Math.floor(x * MASK_SIZE);
    const lit = before.length > 0 && inside(this.outlines[0], pixel) && this.range === null;
    const body = before.length ? [] : bodyAround(this.finder, picture, size, x, y);
    this.guessed = !before.length && !body.length;
    // With a body found, the click itself would only pull towards whatever small thing it landed on.
    const clicks = body.length ? body : [...before, { x, y, on: !lit }];
    const { logits } = await this.tracker.next(picture, { moment, clicks });
    this.clicks.set(moment, clicks);
    this.range = null; // earlier outlines no longer apply
    this.started = null;
    this.outlines = [packOutline(logits)];
    return this.outlines[0] ? this.paint(this.outlines[0]) : null;
  }

  /** Who would be followed in this picture, going by the clicks alone. */
  async peek(picture: CanvasImageSource): Promise<OffscreenCanvas | null> {
    this.tracker.restart();
    const outline = packOutline((await this.tracker.next(picture)).logits);
    this.tracker.restart();
    return outline && this.paint(outline);
  }

  covers(from: number, to: number): boolean {
    return this.range !== null && this.range[0] === from && this.range[1] === to;
  }

  /** Finds the dancer from `from` to `to` seconds. Return false from `step` to stop. */
  async follow(clip: ClipReader, from: number, to: number, step: (seconds: number, picture: CanvasImageSource, highlight: OffscreenCanvas | null) => boolean): Promise<void> {
    this.range = null;
    this.outlines = [];
    this.started = { from };
    this.tracker.restart();
    for await (const { source, timeMs } of clip.frames(OUTLINE_FPS, from, to)) {
      const outline = packOutline((await this.tracker.next(source)).logits);
      this.outlines.push(outline);
      if (!step(timeMs / 1000, source, outline && this.paint(outline))) return;
    }
    this.shape = '';
    this.window = null;
    if (this.outlines.length) this.range = [from, to];
    await this.tracker.unload(); // the detection needs the memory now
  }

  /** The picture with everybody else dimmed and blurred; null while the dancer is out of view. Reused by the next call. */
  only(picture: CanvasImageSource & { width: number; height: number }, seconds: number, size: [number, number]): HTMLCanvasElement | null {
    const [a, b] = neighbours(seconds, this.range![0], this.outlines.length);
    if (!this.outlines[a] && !this.outlines[b]) return null;
    if (this.shape !== `${a}-${b}`) {
      this.shape = `${a}-${b}`;
      const next = chooseWindow(this.box(a, b, size), size, this.window);
      this.moved = next !== this.window && !(next.width === size[0] && this.window?.width === size[0]);
      this.window = next;
      const ctx = this.wide.getContext('2d')!;
      ctx.clearRect(0, 0, MASK_SIZE, MASK_SIZE);
      for (const o of [this.outlines[a], this.outlines[b]]) {
        if (!o) continue;
        const shape = this.paint(o);
        for (let i = 0; i < 16; i++) {
          const angle = (i * Math.PI) / 8;
          for (const r of [MARGIN / 2, MARGIN]) ctx.drawImage(shape, Math.cos(angle) * r, Math.sin(angle) * r);
        }
      }
    }
    const [w, h] = size;
    this.size = size;
    const { left, top, width, height } = this.window!;
    for (const c of [this.output, this.cutout]) if (c.width !== width || c.height !== height) Object.assign(c, { width, height });
    const cut = this.cutout.getContext('2d')!;
    cut.globalCompositeOperation = 'copy';
    cut.drawImage(this.wide, -left, -top, w, h);
    cut.globalCompositeOperation = 'source-in';
    cut.drawImage(picture, -left, -top, w, h);
    // Shrinking and enlarging blurs in every browser; canvas filters are missing in Safari.
    this.small.width = 160;
    this.small.height = Math.max(1, Math.round((160 * h) / w));
    this.small.getContext('2d')!.drawImage(picture, 0, 0, this.small.width, this.small.height);
    const ctx = this.output.getContext('2d')!;
    ctx.drawImage(this.small, -left, -top, w, h);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.75)';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(this.cutout, 0, 0);
    return this.output;
  }

  /** Turns a pose found in the last picture from only() into one for the whole picture; null when it is somebody else's. */
  accept(found: PoseFrame): PoseFrame | null {
    const pose = fromWindow(found, this.window!, this.size);
    const [a, b] = this.shape.split('-').map(Number);
    const hits = TORSO.filter((name) => {
      const i = JOINT_INDEX[name];
      const x = Math.floor(pose.image[i * 2]! * MASK_SIZE);
      const y = Math.floor(pose.image[i * 2 + 1]! * MASK_SIZE);
      for (let dy = -NEAR; dy <= NEAR; dy += 2) {
        for (let dx = -NEAR; dx <= NEAR; dx += 2) {
          const [px, py] = [x + dx, y + dy];
          if (px < 0 || py < 0 || px >= MASK_SIZE || py >= MASK_SIZE) continue;
          const pixel = py * MASK_SIZE + px;
          if (inside(this.outlines[a!], pixel) || inside(this.outlines[b!], pixel)) return true;
        }
      }
      return false;
    });
    return hits.length >= 3 ? pose : null;
  }

  private box(a: number, b: number, [w, h]: [number, number]): Window {
    let [x0, y0, x1, y1] = [MASK_SIZE, MASK_SIZE, 0, 0];
    for (const o of [this.outlines[a], this.outlines[b]]) {
      for (let i = 0; o && i < MASK_SIZE * MASK_SIZE; i++) {
        if (!inside(o, i)) continue;
        const [x, y] = [i % MASK_SIZE, Math.floor(i / MASK_SIZE)];
        [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
      }
    }
    return { left: (x0 / MASK_SIZE) * w, top: (y0 / MASK_SIZE) * h, width: ((x1 - x0) / MASK_SIZE) * w, height: ((y1 - y0) / MASK_SIZE) * h };
  }

  dispose(): void {
    this.finder.close();
    void this.tracker.unload();
  }

  private paint(outline: Uint8Array): OffscreenCanvas {
    const ctx = this.mask.getContext('2d')!;
    const image = ctx.createImageData(MASK_SIZE, MASK_SIZE);
    for (let i = 0; i < MASK_SIZE * MASK_SIZE; i++) if (inside(outline, i)) image.data.set([255, 200, 60, 255], i * 4);
    ctx.putImageData(image, 0, 0);
    return this.mask;
  }
}
