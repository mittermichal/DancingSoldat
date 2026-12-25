import type { InferenceSession, Tensor } from 'onnxruntime-web';
import tables from './edgetam-tables.json';

/** The model sees the whole picture squeezed into a square of this size. */
const INPUT = 1024;
export const MASK_SIZE = 256;
const RECENT = 6;
const POINTERS = 16;
const BLOCK = 512;
const DIM = 64;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

interface Memory {
  tokens: Float32Array;
  position: Float32Array;
  pointer: Float32Array;
  index: number;
}

export interface MaskResult {
  /** MASK_SIZE x MASK_SIZE over the whole picture; above 0 is the dancer. */
  logits: Float32Array;
  /** The model believes the dancer is visible. */
  visible: boolean;
  /** Its own estimate of the outline's quality, 0..1. */
  quality: number;
}

export interface Click {
  /** 0..1 in the picture. */
  x: number;
  y: number;
  /** False marks something that does not belong to the dancer. */
  on: boolean;
}

export interface DancerTracker {
  /** Pass all clicks made at one moment to choose the dancer; without them the chosen one is followed. */
  next(picture: CanvasImageSource, choice?: { moment: number; clicks: Click[] }): Promise<MaskResult>;
  /** Forget the last moments, but not what was clicked: for following from another place in the video. */
  restart(): void;
  /** Frees a lot of memory. What was clicked is kept, and next() loads the model again. */
  unload(): Promise<void>;
}

export interface TrackerModels {
  vision: Uint8Array;
  decoder: Uint8Array;
  attention: Uint8Array;
  encoder: Uint8Array;
}

/** Follows one person through a video with EdgeTAM. Port of the memory handling in Hugging Face's EdgeTamVideoModel. */
export async function createDancerTracker(models: TrackerModels): Promise<DancerTracker> {
  const ort = await import('onnxruntime-web/webgpu');
  ort.env.logLevel = 'error';
  const sessions: InferenceSession[] = [];
  const create = async (data: Uint8Array, onGpu: string[] = []): Promise<InferenceSession> => {
    const session = await ort.InferenceSession.create(data, {
      executionProviders: ['webgpu'],
      preferredOutputLocation: Object.fromEntries(onGpu.map((n) => [n, 'gpu-buffer' as const])),
    });
    sessions.push(session);
    return session;
  };
  const unload = async (): Promise<void> => void (await Promise.all(sessions.splice(0).map((s) => s.release())));
  let vision: InferenceSession, decoder: InferenceSession, attention: InferenceSession, encoder: InferenceSession;
  const load = async (): Promise<void> => {
    if (sessions.length) return;
    try {
      vision = await create(models.vision, ['feats0', 'feats1']);
      decoder = await create(models.decoder);
      attention = await create(models.attention);
      encoder = await create(models.encoder);
    } catch (e) {
      await unload();
      throw e;
    }
  };
  await load(); // problems should show up now and not at the first click

  const canvas = new OffscreenCanvas(INPUT, INPUT);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const pixels = new Float32Array(3 * INPUT * INPUT);
  const large = new Float32Array(INPUT * INPUT);
  const float = (data: Float32Array, dims: number[]): Tensor => new ort.Tensor('float32', data, dims);

  let index = 0;
  let clicked: (Memory & { moment: number })[] = [];
  let recent: Memory[] = [];
  let position: Tensor | null = null; // the same for every picture

  const fromMemory = async (feats: Float32Array): Promise<Float32Array> => {
    const blocks: [Memory, number][] = clicked.map((m) => [m, RECENT]);
    for (const m of recent) if (index - m.index <= RECENT) blocks.push([m, index - m.index - 1]);
    const tokens = new Float32Array(blocks.length * BLOCK * DIM);
    const where = new Float32Array(tokens.length);
    blocks.forEach(([m, row], b) => {
      tokens.set(m.tokens, b * BLOCK * DIM);
      const start = b * BLOCK * DIM;
      for (let i = 0; i < BLOCK * DIM; i++) where[start + i] = m.position[i]! + tables.temporal[row * DIM + (i % DIM)]!;
    });
    const pointers = [...clicked, ...recent.filter((m) => index - m.index < POINTERS).reverse()];
    const pointerData = new Float32Array(pointers.length * 256);
    pointers.forEach((m, i) => pointerData.set(m.pointer, i * 256));
    // (channels, rows * columns) to (rows * columns, channels)
    const n = blocks.length * BLOCK;
    const { conditioned_features: out } = await attention.run({
      current_vision_features: float(swap(feats, 256, 4096), [4096, 1, 256]),
      current_vision_position_embeddings: position!,
      spatial_memory: float(tokens, [n, 1, DIM]),
      spatial_memory_position_embeddings: float(where, [n, 1, DIM]),
      pointer_memory: float(pointerData, [pointers.length * 4, 1, DIM]),
      pointer_memory_position_embeddings: float(new Float32Array(pointerData.length), [pointers.length * 4, 1, DIM]),
    });
    return swap(out!.data as Float32Array, 4096, 256);
  };

  return {
    unload,
    restart: () => void (recent = []),
    async next(picture, choice) {
      const start = !!choice;
      if (!start && !clicked.length) throw new Error('Choose the dancer first.');
      ctx.drawImage(picture, 0, 0, INPUT, INPUT); // first, because a video may move on while the model loads
      await load();
      const rgba = ctx.getImageData(0, 0, INPUT, INPUT).data;
      for (let c = 0; c < 3; c++) {
        const scale = 1 / 255 / STD[c]!;
        const shift = MEAN[c]! / STD[c]!;
        for (let i = 0, o = c * INPUT * INPUT; i < INPUT * INPUT; i++) pixels[o + i] = rgba[i * 4 + c]! * scale - shift;
      }
      const wanted = position ? ['feats0', 'feats1', 'feats2'] : ['feats0', 'feats1', 'feats2', 'pos2'];
      const seen = await vision.run({ pixel_values: float(pixels, [1, 3, INPUT, INPUT]) }, wanted);
      position ??= float(swap(seen.pos2!.data as Float32Array, 256, 4096), [4096, 1, 256]);
      const feats = seen.feats2!.data as Float32Array;
      const conditioned = start ? feats.map((v, i) => v + tables.noMemory[i >> 12]!) : await fromMemory(feats);

      const points = choice ? choice.clicks : [{ x: 0, y: 0, on: false }];
      const found = await decoder.run(
        {
          feats0: seen.feats0!,
          feats1: seen.feats1!,
          feats2: float(conditioned, [1, 256, 64, 64]),
          input_points: float(Float32Array.from(points.flatMap((p) => [p.x * INPUT, p.y * INPUT])), [1, 1, points.length, 2]),
          input_labels: new ort.Tensor('int32', Int32Array.from(points, (p) => (start ? Number(p.on) : -1)), [1, 1, points.length]),
        },
        ['pred_masks', 'iou_scores', 'object_pointer', 'object_score_logits'],
      );
      seen.feats0!.dispose();
      seen.feats1!.dispose();
      const scores = found.iou_scores!.data as Float32Array;
      const best = scores.indexOf(Math.max(...scores));
      const visible = (found.object_score_logits!.data as Float32Array)[0]! > 0;
      const all = found.pred_masks!.data as Float32Array;
      const size = MASK_SIZE * MASK_SIZE;
      const logits = all.slice(all.length > size ? best * size : 0, (all.length > size ? best * size : 0) + size);
      if (!visible) logits.fill(-1024);

      enlarge(logits, large);
      const memory = await encoder.run({
        vision_features: float(feats, [1, 256, 64, 64]),
        pred_masks_high_res: float(large, [1, 1, INPUT, INPUT]),
        is_mask_from_pts: new ort.Tensor('bool', [start], [1]),
      });
      const entry: Memory = {
        tokens: memory.memory_tokens!.data as Float32Array,
        position: memory.memory_pos_enc!.data as Float32Array,
        pointer: (found.object_pointer!.data as Float32Array).slice(0, 256),
        index,
      };
      if (choice) clicked = [...clicked.filter((m) => m.moment !== choice.moment), { ...entry, moment: choice.moment }].slice(-4);
      else recent = [...recent, entry].slice(-POINTERS);
      index++;
      return { logits, visible, quality: scores[best]! };
    },
  };
}

function swap(data: Float32Array, rows: number, columns: number): Float32Array {
  const out = new Float32Array(rows * columns);
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) out[c * rows + r] = data[r * columns + c]!;
  return out;
}

/** Bilinear, pixel centres aligned, MASK_SIZE to INPUT. */
function enlarge(from: Float32Array, to: Float32Array): void {
  const ratio = MASK_SIZE / INPUT;
  const at = Array.from({ length: INPUT }, (_, i) => {
    const p = Math.min(MASK_SIZE - 1, Math.max(0, (i + 0.5) * ratio - 0.5));
    const low = Math.floor(p);
    return [low, Math.min(MASK_SIZE - 1, low + 1), p - low] as const;
  });
  for (let y = 0; y < INPUT; y++) {
    const [y0, y1, fy] = at[y]!;
    for (let x = 0; x < INPUT; x++) {
      const [x0, x1, fx] = at[x]!;
      const top = from[y0 * MASK_SIZE + x0]! * (1 - fx) + from[y0 * MASK_SIZE + x1]! * fx;
      const bottom = from[y1 * MASK_SIZE + x0]! * (1 - fx) + from[y1 * MASK_SIZE + x1]! * fx;
      to[y * INPUT + x] = top * (1 - fy) + bottom * fy;
    }
  }
}
