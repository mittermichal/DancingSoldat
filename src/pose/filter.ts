import { JOINT_INDEX, type PoseFrame, type Vec3 } from '../types';

export interface PoseSmootherOptions {
  /** Cut-off frequency at rest, Hz. Lower is steadier but slower. */
  minCutoff?: number;
  /** How much faster the filter follows per m/s of joint speed, Hz. Higher means less lag. */
  beta?: number;
  /** The same two for the root's position across the picture. */
  rootMinCutoff?: number;
  rootBeta?: number;
  /** And for its distance from the camera, which jumps by centimetres every frame. */
  depthMinCutoff?: number;
  depthBeta?: number;
  /** Cut-off for the speed estimate, Hz. */
  speedCutoff?: number;
  /** Joints below `low` confidence are held; from `high` on they are fully trusted. */
  low?: number;
  high?: number;
  /** How long a low-confidence joint (or a missing root) stays where it was, ms; then it follows slowly. */
  holdMs?: number;
  /** A longer pause than this between frames starts over, ms. */
  maxGapMs?: number;
}

const DEFAULTS: Required<PoseSmootherOptions> = {
  minCutoff: 1, beta: 3, rootMinCutoff: 0.8, rootBeta: 2, depthMinCutoff: 0.4, depthBeta: 0.3, speedCutoff: 2, low: 0.2, high: 0.55, holdMs: 250, maxGapMs: 500,
};
/** How much of a normal step an untrusted joint takes once `holdMs` is over. */
const UNTRUSTED_STEP = 0.15;
/** A torso turning further than this between two frames is more likely mistaken for its own back, radians. */
const FLIP = (100 * Math.PI) / 180;

const smoothing = (cutoff: number, dt: number) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));

/** One-Euro filter on a point. The speed is that of the whole point, so all three axes get the same lag. */
class PointFilter {
  private velocity: Vec3 = [0, 0, 0];
  private raw: Vec3;
  value: Vec3;
  constructor(start: Vec3) {
    this.value = [...start];
    this.raw = [...start];
  }
  step(p: Vec3, dt: number, minCutoff: number, beta: number, speedCutoff: number, trust: number): void {
    const a = smoothing(speedCutoff, dt) * trust;
    for (let k = 0; k < 3; k++) {
      this.velocity[k]! += a * ((p[k]! - this.raw[k]!) / dt - this.velocity[k]!);
      this.raw[k]! += trust * (p[k]! - this.raw[k]!);
    }
    const s = smoothing(minCutoff + beta * Math.hypot(...this.velocity), dt) * trust;
    for (let k = 0; k < 3; k++) this.value[k]! += s * (p[k]! - this.value[k]!);
  }
}

/** Direction the torso faces, seen from above; NaN when it is edge-on to the ground. */
function facing(joints: ArrayLike<number>): number {
  const { leftShoulder, rightShoulder, leftHip, rightHip } = JOINT_INDEX;
  const across = (k: number) =>
    joints[leftShoulder * 3 + k]! - joints[rightShoulder * 3 + k]! + joints[leftHip * 3 + k]! - joints[rightHip * 3 + k]!;
  const [x, y] = [across(0), across(1)];
  return Math.hypot(x, y) > 0.1 ? Math.atan2(y, x) : NaN;
}

/** Smooths 3D joints and root over time. `image` and `confidence` pass through unchanged. */
export class PoseSmoother {
  private readonly o: Required<PoseSmootherOptions>;
  private joints: PointFilter[] = [];
  private distrustedMs: number[] = [];
  private root: PointFilter | null = null;
  private depth: PointFilter | null = null;
  private yaw = NaN;
  private flipped = false;
  private rootMissingMs = 0;
  private rootDoubtMs = 0;
  private lastTime: number | null = null;

  constructor(opts: PoseSmootherOptions = {}) {
    this.o = { ...DEFAULTS, ...opts };
  }

  reset(): void {
    this.joints = [];
    this.distrustedMs = [];
    this.root = null;
    this.depth = null;
    this.yaw = NaN;
    this.flipped = false;
    this.rootMissingMs = 0;
    this.rootDoubtMs = 0;
    this.lastTime = null;
  }

  push(f: PoseFrame): PoseFrame {
    const o = this.o;
    const elapsed = this.lastTime === null ? 0 : f.timeMs - this.lastTime;
    if (elapsed < 0 || elapsed > o.maxGapMs || this.joints.length !== f.confidence.length) this.reset();
    const first = this.lastTime === null;
    this.lastTime = f.timeMs;
    const dt = elapsed / 1000;

    // Both models sometimes swap front and back for one frame. Wait one frame before believing such a turn.
    const yaw = facing(f.joints);
    const turn = Math.abs(Math.atan2(Math.sin(yaw - this.yaw), Math.cos(yaw - this.yaw)));
    this.flipped = turn > FLIP && !this.flipped;
    if (!this.flipped && !Number.isNaN(yaw)) this.yaw = yaw;

    for (let i = 0; i < f.confidence.length; i++) {
      const p: Vec3 = [f.joints[i * 3]!, f.joints[i * 3 + 1]!, f.joints[i * 3 + 2]!];
      const valid = p.every(Number.isFinite);
      if (first) {
        this.joints.push(new PointFilter(valid ? p : [0, 0, 0]));
        this.distrustedMs.push(0);
      } else if (elapsed > 0 && !this.flipped) {
        const c = valid ? f.confidence[i]! : 0;
        let trust = this.trust(c);
        this.distrustedMs[i] = trust > 0 ? 0 : this.distrustedMs[i]! + elapsed;
        if (this.distrustedMs[i]! > o.holdMs) trust = UNTRUSTED_STEP;
        if (valid && trust > 0) this.joints[i]!.step(p, dt, o.minCutoff, o.beta, o.speedCutoff, trust);
      }
    }
    const hips = Math.min(f.confidence[JOINT_INDEX.leftHip]!, f.confidence[JOINT_INDEX.rightHip]!);
    this.pushRoot(f.root, elapsed, first ? 1 : this.trust(hips));

    const joints = new Float32Array(f.joints.length);
    this.joints.forEach((j, i) => joints.set(j.value, i * 3));
    return {
      timeMs: f.timeMs, joints, confidence: f.confidence.slice(), image: f.image.slice(),
      root: this.root && this.depth ? [this.depth.value[0], this.root.value[1], this.root.value[2]] : null,
    };
  }

  private trust(confidence: number): number {
    const x = Math.min(1, Math.max(0, (confidence - this.o.low) / (this.o.high - this.o.low)));
    return x * x * (3 - 2 * x);
  }

  private pushRoot(root: Vec3 | null, elapsed: number, trust: number): void {
    if (!root || !root.every(Number.isFinite)) {
      this.rootMissingMs += elapsed;
      if (this.rootMissingMs > this.o.holdMs) this.root = null;
      return;
    }
    // Seen, but not reliably: hold it as long as a doubtful joint.
    this.rootDoubtMs = trust > 0 ? 0 : this.rootDoubtMs + elapsed;
    const dt = (elapsed + this.rootMissingMs) / 1000;
    this.rootMissingMs = 0;
    const across: Vec3 = [0, root[1], root[2]];
    const depth: Vec3 = [root[0], 0, 0];
    if (!this.root || !this.depth) {
      this.root = new PointFilter(across);
      this.depth = new PointFilter(depth);
    } else if (elapsed > 0) {
      const { rootMinCutoff, rootBeta, depthMinCutoff, depthBeta, speedCutoff, holdMs } = this.o;
      const t = this.rootDoubtMs > holdMs ? UNTRUSTED_STEP : trust;
      this.root.step(across, dt, rootMinCutoff, rootBeta, speedCutoff, t);
      this.depth.step(depth, dt, depthMinCutoff, depthBeta, speedCutoff, t);
    }
  }
}
