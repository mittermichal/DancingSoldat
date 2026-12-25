import {
  AudioBufferSource, BufferTarget, CanvasSource, getFirstEncodableAudioCodec, getFirstEncodableVideoCodec,
  Mp4OutputFormat, Output, QUALITY_HIGH, WebMOutputFormat,
} from 'mediabunny';
import type { ClipReader } from '../pose/clip-reader';
import type { SoldierScene } from '../render/scene';
import { Page } from './page';
import { frameCount, type Performance } from './take';

export interface VideoResult {
  blob: Blob;
  extension: 'mp4' | 'webm';
  /** False when the clip has sound but this browser could not carry it over. */
  soundKept: boolean;
}

export interface VideoOptions {
  fps?: number;
  /** Shown to the left of the soldier. */
  original?: { clip: ClipReader; width: number; height: number; mirrored: boolean } | null;
  caption?: string;
  /** Makes a WebM: MP4 has no transparency that browsers can write. */
  transparent?: boolean;
  onProgress?: (fraction: number) => void;
  cancelled?: () => boolean;
}

/** Decodes the clip's sound; null when it has none (or none this browser understands). */
async function decodeSound(source: Blob): Promise<AudioBuffer | null> {
  try {
    return await new OfflineAudioContext(2, 1, 48000).decodeAudioData(await source.arrayBuffer());
  } catch {
    return null;
  }
}

/** The part of the sound that belongs to the take; null when there is none. */
function cut(sound: AudioBuffer | null, start: number, duration: number): AudioBuffer | null {
  if (!sound) return null;
  const from = Math.round(start * sound.sampleRate);
  const length = Math.min(sound.length - from, Math.round(duration * sound.sampleRate));
  if (length <= 0) return null;
  const part = new AudioBuffer({ length, numberOfChannels: sound.numberOfChannels, sampleRate: sound.sampleRate });
  for (let c = 0; c < sound.numberOfChannels; c++) part.copyToChannel(sound.getChannelData(c).subarray(from, from + length), c);
  return part;
}

/** Renders frame by frame, independent of how fast this computer can play it live. Null when cancelled. */
export async function renderTake(
  scene: SoldierScene, canvas: HTMLCanvasElement, take: Performance, options: VideoOptions = {},
): Promise<VideoResult | null> {
  const { fps = 30, original = null, transparent = false, onProgress, cancelled } = options;
  if (typeof VideoEncoder === 'undefined') throw new Error('This browser cannot encode video.');
  const page = new Page(document.createElement('canvas'), { aspect: original && original.width / original.height, caption: options.caption ?? '', transparent });
  const { layout } = page;
  const size = { width: layout.width, height: layout.height };
  const h264 = transparent ? null : await getFirstEncodableVideoCodec(['avc'], size);
  const codec = h264 ?? (await getFirstEncodableVideoCodec(transparent ? ['vp9', 'vp8'] : ['vp9', 'av1', 'vp8'], size));
  if (!codec) throw new Error(transparent ? 'This browser cannot make transparent videos.' : 'This browser has no usable video encoder.');
  const target = new BufferTarget();
  const output = new Output({ format: h264 ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(), target });
  const picture = new CanvasSource(page.canvas, { codec, bitrate: QUALITY_HIGH, alpha: transparent ? 'keep' : 'discard' });
  output.addVideoTrack(picture, { frameRate: fps });

  const sound = take.source ? cut(await decodeSound(take.source), take.startMs / 1000, take.durationMs / 1000) : null;
  const audioCodec = sound && (await getFirstEncodableAudioCodec(h264 ? ['aac', 'opus'] : ['opus']));
  const audio = sound && audioCodec ? new AudioBufferSource({ codec: audioCodec, bitrate: QUALITY_HIGH }) : null;
  if (audio) output.addAudioTrack(audio);

  const from = take.startMs / 1000;
  const film = original?.clip.frames(fps, from, from + take.durationMs / 1000);
  let filmed = film && (await film.next());

  scene.beginCapture(layout.soldier.width, layout.soldier.height, transparent);
  try {
    await output.start();
    if (audio && sound) await audio.add(sound);
    const total = frameCount(take, fps);
    for (const { index, pose, offset } of take.poses(fps)) {
      if (cancelled?.()) {
        await output.cancel();
        return null;
      }
      scene.setPose(pose, offset);
      scene.render(index / fps);
      // Pictures may be missing; the last one then stays.
      while (film && filmed && !filmed.done && filmed.value.timeMs <= take.startMs + ((index + 0.6) * 1000) / fps) {
        page.drawOriginal(filmed.value.source, original!.mirrored);
        filmed = await film.next();
      }
      page.drawSoldier(canvas);
      await picture.add(index / fps, 1 / fps);
      onProgress?.((index + 1) / total);
    }
    await output.finalize();
  } finally {
    await film?.return(undefined);
    scene.endCapture();
  }
  const extension = h264 ? 'mp4' : 'webm';
  return { blob: new Blob([target.buffer!], { type: `video/${extension}` }), extension, soundKept: !sound || !!audio };
}
