/** Ties a saved motion to the video it was made from. */
export interface VideoSync {
  /** File name, size in bytes and length in seconds of the video. */
  video: { name: string; bytes: number; seconds: number };
  /** Moment in the video at which the motion starts, seconds. */
  start: number;
  /** The motion was made from the mirrored picture. */
  mirror: boolean;
  /** Where the first bone was in front of the camera, 3 values per motion frame; NaN while unknown. */
  place: Float32Array;
}

const TAG = 'DancingSoldat1:';

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
const fromBase64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/**
 * One word without spaces. BVH has no comments, and importers read lines after the motion as numbers, but a name after
 * "End Site" is common in the wild and skipped by them (checked with Blender and three.js), so that is where it goes.
 */
export function encodeSync({ place, ...info }: VideoSync): string {
  const bytes = new Uint8Array(place.length * 4);
  const view = new DataView(bytes.buffer);
  place.forEach((v, i) => view.setFloat32(i * 4, v, true));
  return `${TAG}${toBase64(new TextEncoder().encode(JSON.stringify(info)))}:${toBase64(bytes)}`;
}

/** Null when the word is something else or damaged: the motion itself is still fine then. */
export function decodeSync(word: string | undefined): VideoSync | null {
  if (!word?.startsWith(TAG)) return null;
  try {
    const [head, body] = word.slice(TAG.length).split(':');
    const info = JSON.parse(new TextDecoder().decode(fromBase64(head!))) as Omit<VideoSync, 'place'>;
    const { name, bytes, seconds } = info.video;
    if (typeof name !== 'string' || ![bytes, seconds, info.start].every((v) => Number.isFinite(v) && v >= 0)) return null;
    const view = new DataView(fromBase64(body!).buffer);
    const place = Float32Array.from({ length: Math.floor(view.byteLength / 4) }, (_, i) => view.getFloat32(i * 4, true));
    return { video: { name, bytes, seconds }, start: info.start, mirror: info.mirror === true, place };
  } catch {
    return null;
  }
}
