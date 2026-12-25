import type { PoseFrame, Vec3 } from '../types';

/** Time-ordered detections of one clip, sampled with interpolation so playback stays smooth at any frame rate. */
export class PoseTrack {
  private frames: PoseFrame[] = [];

  get length(): number {
    return this.frames.length;
  }

  all(): PoseFrame[] {
    return this.frames.slice();
  }

  first(): PoseFrame | null {
    return this.frames[0] ?? null;
  }

  last(): PoseFrame | null {
    return this.frames.at(-1) ?? null;
  }

  add(frame: PoseFrame): void {
    const i = this.lowerBound(frame.timeMs);
    if (this.frames[i]?.timeMs === frame.timeMs) this.frames[i] = frame;
    else this.frames.splice(i, 0, frame);
  }

  /** Live use: forget what has already been shown. */
  dropBefore(timeMs: number): void {
    const i = this.lowerBound(timeMs);
    if (i > 1) this.frames.splice(0, i - 1);
  }

  /** Null when no detection is within maxGapMs. */
  sample(timeMs: number, maxGapMs = 250): PoseFrame | null {
    const i = this.lowerBound(timeMs);
    const next = this.frames[i];
    const prev = this.frames[i - 1];
    if (next && prev && next.timeMs - prev.timeMs <= maxGapMs) {
      return lerpFrame(prev, next, (timeMs - prev.timeMs) / (next.timeMs - prev.timeMs), timeMs);
    }
    const near = !prev ? next : !next ? prev : timeMs - prev.timeMs < next.timeMs - timeMs ? prev : next;
    return near && Math.abs(near.timeMs - timeMs) <= maxGapMs ? { ...near, timeMs } : null;
  }

  private lowerBound(t: number): number {
    let lo = 0;
    let hi = this.frames.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (this.frames[m]!.timeMs < t) lo = m + 1;
      else hi = m;
    }
    return lo;
  }
}

function lerpFrame(a: PoseFrame, b: PoseFrame, t: number, timeMs: number): PoseFrame {
  const mix = (x: Float32Array, y: Float32Array): Float32Array => x.map((v, i) => v + (y[i]! - v) * t);
  return {
    timeMs,
    joints: mix(a.joints, b.joints),
    confidence: mix(a.confidence, b.confidence),
    image: mix(a.image, b.image),
    root: a.root && b.root ? (a.root.map((v, i) => v + (b.root![i]! - v) * t) as Vec3) : (a.root ?? b.root),
  };
}
