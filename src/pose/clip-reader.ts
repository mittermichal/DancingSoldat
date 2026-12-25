import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny';
import type { FrameSource } from '../types';

export interface ClipReader {
  durationSeconds: number;
  /** One picture per time step from `from` to `to` seconds, in order. The canvas is reused: finish with it before asking for the next. */
  frames(fps: number, from: number, to: number): AsyncGenerator<{ source: FrameSource & CanvasImageSource; timeMs: number }>;
  close(): void;
}

/** Middles of the time steps between two moments, in seconds. */
export function frameTimes(fps: number, from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, Math.floor((to - from) * fps + 1e-6)) }, (_, i) => from + (i + 0.5) / fps);
}

/**
 * Decodes a clip straight through. Seeking a <video> to every frame decodes again from the previous keyframe each time,
 * which takes ever longer in files with few keyframes. Null when this browser cannot decode the file this way.
 */
export async function openClip(file: Blob): Promise<ClipReader | null> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (track && (await track.canDecode())) {
      const durationSeconds = await track.computeDuration();
      const sink = new CanvasSink(track, { poolSize: 2 });
      return {
        durationSeconds,
        async *frames(fps, from, to) {
          const times = frameTimes(fps, from, Math.min(to, durationSeconds));
          let i = 0;
          for await (const picture of sink.canvasesAtTimestamps(times)) {
            const timeMs = times[i++]! * 1000;
            if (picture) yield { source: picture.canvas as HTMLCanvasElement, timeMs };
          }
        },
        close: () => input.dispose(),
      };
    }
  } catch (e) {
    console.warn('Reading this video directly failed, seeking instead.', e);
  }
  input.dispose();
  return null;
}
