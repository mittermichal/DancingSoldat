import type { ProgressFn } from '../types';

export interface ModelSpec {
  label: string;
  /** File name; in dev it is first looked up at /local/<file>. */
  file: string;
  url: string;
  bytes: number;
  sha256: string;
  licence: string;
}

const HF = 'https://huggingface.co/yomita/instanthmr-web/resolve/9912fef8888f50040990c90269bebb080d9af8e5';

export const MODELS = {
  poseLandmarkerHeavy: {
    label: 'MediaPipe Pose Landmarker (heavy)',
    file: 'pose_landmarker_heavy.task',
    url: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task',
    bytes: 30664242,
    sha256: '64437af838a65d18e5ba7a0d39b465540069bc8aae8308de3e318aad31fcbc7b',
    licence: 'Apache-2.0',
  },
  instantHmr: {
    label: 'InstantHMR medium',
    file: 'instanthmr-medium-fit1-web.onnx',
    url: `${HF}/instanthmr-medium-fit1-web.onnx`,
    bytes: 132225321,
    sha256: '053cd7cba3c66bd12c59b9ffea9bc18dc4dfb1307a25617b4a8e251d6318f34f',
    licence: 'SAM License; non-commercial use only',
  },
  mhrBody: {
    label: 'MHR body model',
    file: 'mhr-body-skel.onnx',
    url: `${HF}/mhr-body-skel.onnx`,
    bytes: 12676825,
    sha256: '6002cd707814047d802ab60511719891f8479e31f2c9510bdef9bf44c8d3f369',
    licence: 'Apache-2.0',
  },
} as const satisfies Record<string, ModelSpec>;

/** Everything a backend downloads. InstantHMR uses MediaPipe to find the person. */
export const BACKEND_MODELS: Record<'mediapipe' | 'instanthmr', readonly ModelSpec[]> = {
  mediapipe: [MODELS.poseLandmarkerHeavy],
  instanthmr: [MODELS.poseLandmarkerHeavy, MODELS.instantHmr, MODELS.mhrBody],
};

const EDGETAM = 'https://huggingface.co/jax-image-tools/edgetam-video-onnx/resolve/8ca3d3e4169938e65b552cdf14542fde25e8badb';

/** Follows one chosen person: picture encoder, outline decoder, memory reader, memory writer. */
export const TRACKER_MODELS: readonly ModelSpec[] = [
  {
    label: 'EdgeTAM (vision encoder)',
    file: 'edgetam_vision_encoder.onnx',
    url: `${EDGETAM}/vision_encoder.onnx`,
    bytes: 19826101,
    sha256: '57fe1a2b3d500813fe4987c4209b856920f187ab0b7723d81586b607ea2cffc1',
    licence: 'Apache-2.0',
  },
  {
    label: 'EdgeTAM (mask decoder)',
    file: 'edgetam_mask_decoder.onnx',
    url: `${EDGETAM}/mask_decoder.onnx`,
    bytes: 17800677,
    sha256: 'ee24ee1cae6ecc71889912c1893e08b09f645bb63875108ccd180f7218a3647d',
    licence: 'Apache-2.0',
  },
  {
    label: 'EdgeTAM (memory attention)',
    file: 'edgetam_memory_attention.onnx',
    url: `${EDGETAM}/memory_attention.onnx`,
    bytes: 20914958,
    sha256: '6477d775639905945949508c08a2c652d01e5933c0eb00a02225ae5f6aa1602c',
    licence: 'Apache-2.0',
  },
  {
    label: 'EdgeTAM (memory encoder)',
    file: 'edgetam_memory_encoder.onnx',
    url: `${EDGETAM}/memory_encoder.onnx`,
    bytes: 6692568,
    sha256: '035b30f8fb1f7c99211ada6eb9d72f0819de819ef94310b14e8147dc97f120ec',
    licence: 'Apache-2.0',
  },
];

const CACHE = 'dancing-soldat-models-v1';
const ATTEMPTS = 4;
const STALL_MS = 30_000;

/** The Cache API is missing on insecure origins and may throw in private windows. */
async function openCache(): Promise<Cache | null> {
  try {
    return typeof caches === 'undefined' ? null : await caches.open(CACHE);
  } catch {
    return null;
  }
}

/** The hash is part of the key, so a changed pin never serves an old file. */
const cacheKey = (spec: ModelSpec) => `${spec.url}?sha256=${spec.sha256}`;

async function cachedResponse(spec: ModelSpec): Promise<Response | null> {
  try {
    const hit = await (await openCache())?.match(cacheKey(spec));
    return hit && Number(hit.headers.get('content-length')) === spec.bytes ? hit : null;
  } catch {
    return null;
  }
}

export async function isCached(spec: ModelSpec): Promise<boolean> {
  return (await cachedResponse(spec)) !== null;
}

export async function deleteModel(spec: ModelSpec): Promise<void> {
  try {
    await (await openCache())?.delete(cacheKey(spec));
  } catch {
    // no storage, so nothing is stored
  }
}

class BadFile extends Error {}

async function verify(spec: ModelSpec, data: Uint8Array<ArrayBuffer>): Promise<void> {
  if (!globalThis.crypto?.subtle) return; // insecure origin: the size check has to do
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  if (hex !== spec.sha256) throw new BadFile(`${spec.file}: checksum mismatch`);
}

/** Downloads `url`, resuming after a dropped or stalled connection. */
async function download(url: string, spec: ModelSpec, attempts: number, onBytes: (loaded: number) => void) {
  const data = new Uint8Array(spec.bytes);
  let loaded = 0;
  for (let attempt = 1; ; attempt++) {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(new Error('connection stalled')), STALL_MS);
    };
    try {
      alive();
      const res = await fetch(url, {
        signal: abort.signal,
        headers: loaded > 0 ? { Range: `bytes=${loaded}-` } : {},
      });
      if (!res.ok || !res.body) {
        const message = `${spec.file}: HTTP ${res.status}`;
        // 4xx will not improve by trying again
        throw res.status >= 400 && res.status < 500 && res.status !== 429 ? new BadFile(message) : new Error(message);
      }
      if (res.status !== 206) loaded = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        alive();
        if (loaded + value.length > spec.bytes) {
          void reader.cancel();
          throw new BadFile(`${spec.file}: larger than expected`);
        }
        data.set(value, loaded);
        loaded += value.length;
        onBytes(loaded);
      }
      if (loaded !== spec.bytes) throw new Error(`${spec.file}: got ${loaded} of ${spec.bytes} bytes`);
      return data;
    } catch (e) {
      if (e instanceof BadFile || attempt >= attempts) throw e;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    } finally {
      clearTimeout(timer);
    }
  }
}

async function load(spec: ModelSpec, onProgress: ProgressFn): Promise<Uint8Array<ArrayBuffer>> {
  const report = (n: number) => onProgress(n, spec.bytes, spec.label);
  const hit = await cachedResponse(spec);
  if (hit) {
    try {
      const data = new Uint8Array(await hit.arrayBuffer());
      if (data.length === spec.bytes) {
        report(spec.bytes);
        return data;
      }
    } catch {
      // unreadable entry: fetch again
    }
    await deleteModel(spec);
  }

  let data: Uint8Array<ArrayBuffer> | null = null;
  if (import.meta.env.DEV) {
    try {
      data = await download(`/local/${spec.file}`, spec, 1, report);
      await verify(spec, data);
    } catch {
      data = null;
    }
  }
  if (!data) {
    data = await download(spec.url, spec, ATTEMPTS, report);
    await verify(spec, data);
  }

  // Only complete, verified data gets here. A full or blocked store costs a new download next time, nothing more.
  try {
    await (await openCache())?.put(
      cacheKey(spec),
      new Response(data, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(spec.bytes) } }),
    );
  } catch (e) {
    console.warn(`Could not store ${spec.file}; it will be downloaded again next time.`, e);
  }
  return data;
}

const inFlight = new Map<string, { promise: Promise<Uint8Array<ArrayBuffer>>; listeners: Set<ProgressFn> }>();

/** Returns the model from browser storage, else downloads, checks and stores it. Do not modify the result: calls share it. */
export function getModel(spec: ModelSpec, onProgress?: ProgressFn): Promise<Uint8Array<ArrayBuffer>> {
  const key = cacheKey(spec);
  let entry = inFlight.get(key);
  if (!entry) {
    const listeners = new Set<ProgressFn>();
    const promise = load(spec, (...args) => listeners.forEach((l) => l(...args))).finally(() => inFlight.delete(key));
    entry = { promise, listeners };
    inFlight.set(key, entry);
  }
  if (onProgress) entry.listeners.add(onProgress);
  return entry.promise;
}

/** Loads several models at once, reporting progress over all of them. */
export function getModels(specs: readonly ModelSpec[], onProgress?: ProgressFn): Promise<Uint8Array<ArrayBuffer>[]> {
  const loaded = specs.map(() => 0);
  const total = specs.reduce((sum, s) => sum + s.bytes, 0);
  return Promise.all(
    specs.map((spec, i) =>
      getModel(spec, (n, _total, label) => {
        loaded[i] = n;
        onProgress?.(loaded.reduce((a, b) => a + b, 0), total, label);
      }),
    ),
  );
}
