import type { Motion } from './bvh-import';
import { mirrorFrame, Retargeter } from '../retarget/retargeter';
import type { PoseTrack } from '../retarget/track';
import type { PoseFrame, Skeleton, SkeletonPose, Vec3 } from '../types';

/** A finished performance: detections plus the settings needed to replay them exactly. */
export interface Take {
  name: string;
  track: PoseTrack;
  startMs: number;
  durationMs: number;
  /** Original clip, for its sound. */
  source: Blob | null;
}

export interface TakeSettings {
  mirror: boolean;
  rootMotion: boolean;
  cameraPitch: number;
}

export interface TakeFrame {
  index: number;
  pose: SkeletonPose;
  offset: Vec3;
  /** The detection behind the pose, already mirrored if asked for; null while nobody is detected. */
  seen: PoseFrame | null;
}

/** Anything that can be filmed: a take, or a motion that was opened. */
export interface Performance {
  startMs: number;
  durationMs: number;
  /** Original clip, for its sound. */
  source: Blob | null;
  poses(fps: number): Iterable<{ index: number; pose: SkeletonPose; offset: Vec3 }>;
}

export const takePerformance = (take: Take, skeleton: Skeleton, settings: TakeSettings): Performance => ({
  startMs: take.startMs,
  durationMs: take.durationMs,
  source: take.source,
  poses: (fps) => replay(take, skeleton, settings, fps),
});

/** The part of a motion between two moments of the video, in which it starts at `start` seconds. Null when they do not meet. */
export function motionPerformance(motion: Motion, start: number, from: number, to: number, source: Blob | null): Performance | null {
  const first = Math.max(from, start);
  const durationMs = (Math.min(to, start + motion.durationSeconds) - first) * 1000;
  if (!(durationMs > 0)) return null;
  return {
    startMs: first * 1000,
    durationMs,
    source,
    *poses(fps) {
      for (let index = 0; index < frameCount({ durationMs }, fps); index++) {
        const at = motion.sample(first - start + index / fps);
        if (at) yield { index, pose: at.pose, offset: at.offset };
      }
    },
  };
}

export const frameCount = (take: { durationMs: number }, fps: number): number => Math.max(1, Math.round((take.durationMs / 1000) * fps));

/** Replays a take at a fixed rate. Yielded objects are reused. While nobody is detected the last pose is held. */
export function* replay(take: Take, skeleton: Skeleton, settings: TakeSettings, fps: number): Generator<TakeFrame> {
  const retargeter = new Retargeter(skeleton, settings);
  const first = take.track.first();
  if (!first) throw new Error('This recording has no detected poses.');
  const orient = (f: PoseFrame): PoseFrame => (settings.mirror ? mirrorFrame(f) : f);
  let current = retargeter.apply(orient(first));
  retargeter.reset();
  for (let index = 0; index < frameCount(take, fps); index++) {
    const frame = take.track.sample(take.startMs + (index * 1000) / fps, 500);
    const seen = frame && orient(frame);
    if (seen) current = retargeter.apply(seen);
    yield { index, pose: current.pose, offset: current.offset, seen };
  }
}
