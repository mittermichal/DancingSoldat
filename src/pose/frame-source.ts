import type { FrameSource } from '../types';

/** Pixel size of a source; [0, 0] while a video or image has no data yet. */
export function sourceSize(source: FrameSource): [number, number] {
  if (source instanceof HTMLVideoElement) {
    return source.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA ? [source.videoWidth, source.videoHeight] : [0, 0];
  }
  if (source instanceof HTMLImageElement) return [source.naturalWidth, source.naturalHeight];
  return [source.width, source.height];
}
