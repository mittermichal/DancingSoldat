/**
 * Dev-only checks of the pose backends; not part of the app.
 *   preview.html?backend=mediapipe|instanthmr & run=still|clip|soak|loss
 *     src=/local/x   image for still, video for clip and soak
 *     at=12.3        clip: stop at this second and leave the overlay up
 *     shots=30,600   clip: frames whose overlay is sent to `post`
 *     minutes=3      soak
 *     post=<url>     also sends results as JSON to <url>/<name>
 */
import { JOINTS, type PoseBackend, type PoseFrame } from '../types';
import { drawPoseOverlay } from './overlay';

const q = new URLSearchParams(location.search);
const kind = q.get('backend') === 'instanthmr' ? 'instanthmr' : 'mediapipe';
const run = q.get('run') ?? 'clip';
const FPS = 30;
const canvas = document.querySelector('canvas')!;
const ctx = canvas.getContext('2d')!;

function log(name: string, value: unknown): void {
  const text = `POSE ${name} ${JSON.stringify(value)}`;
  console.log(text);
  document.querySelector('pre')!.textContent += `${text}\n`;
}
async function post(name: string, value: unknown): Promise<void> {
  const base = q.get('post');
  if (base) await fetch(`${base}/${name}`, { method: 'POST', body: JSON.stringify(value) });
}
const round = (a: ArrayLike<number>) => Array.from(a, (v) => Math.round(v * 1e4) / 1e4);
const toJson = (f: PoseFrame) => ({
  timeMs: Math.round(f.timeMs * 100) / 100,
  joints: round(f.joints), confidence: round(f.confidence), image: round(f.image), root: f.root && round(f.root),
});
const quantile = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.floor(p * (a.length - 1))] ?? NaN;

function draw(source: CanvasImageSource, w: number, h: number, frame: PoseFrame | null): void {
  canvas.width = w;
  canvas.height = h;
  ctx.drawImage(source, 0, 0);
  if (frame) drawPoseOverlay(ctx, frame, w, h);
}

async function createBackend(): Promise<PoseBackend> {
  if (kind === 'mediapipe') return (await import('./mediapipe')).createMediaPipeBackend();
  return (await import('./instanthmr')).createInstantHmrBackend();
}

async function openVideo(src: string): Promise<HTMLVideoElement> {
  const video = document.createElement('video');
  video.muted = true;
  video.src = src;
  video.preload = 'auto';
  await new Promise((resolve, reject) => {
    video.onloadeddata = resolve;
    video.onerror = () => reject(new Error(`cannot play ${src}`));
  });
  return video;
}
async function seek(video: HTMLVideoElement, seconds: number): Promise<void> {
  const done = new Promise((r) => video.addEventListener('seeked', r, { once: true }));
  video.currentTime = seconds;
  await done;
}

async function still(backend: PoseBackend): Promise<void> {
  const img = new Image();
  img.src = q.get('src') ?? '/local/pose.jpg';
  await img.decode();
  let frame: PoseFrame | null = null;
  for (let i = 0; i < 6; i++) frame = await backend.detect(img, i * 33);
  draw(img, img.naturalWidth, img.naturalHeight, frame);
  if (frame) log('joints', Object.fromEntries(JOINTS.map((n, i) => [n, round(frame!.joints.subarray(i * 3, i * 3 + 3))])));
  log('root', frame?.root);
  if (frame) await post(`still-${kind}`, toJson(frame));
}

async function clip(backend: PoseBackend): Promise<void> {
  const video = await openVideo(q.get('src') ?? '/local/dance.webm');
  const end = q.has('at') ? Number(q.get('at')) : video.duration;
  const count = Math.floor(end * FPS);
  const shots = new Set((q.get('shots') ?? '').split(',').filter(Boolean).map(Number));
  const frames: PoseFrame[] = [];
  const times: number[] = [];
  for (let i = 0; i < count; i++) {
    await seek(video, (i + 0.5) / FPS);
    const t0 = performance.now();
    const frame = await backend.detect(video, (i * 1000) / FPS);
    times.push(performance.now() - t0);
    if (frame) frames.push(frame);
    if (i % 10 === 0 || i === count - 1 || shots.has(i)) draw(video, video.videoWidth, video.videoHeight, frame);
    if (shots.has(i)) await post(`shot-${kind}-${i}`, canvas.toDataURL('image/jpeg'));
  }
  log('clip', {
    backend: kind, count, found: frames.length,
    medianMs: quantile(times.slice(5), 0.5), p95Ms: quantile(times.slice(5), 0.95), firstMs: times[0],
  });
  await post(`clip-${kind}`, frames.map(toJson));
}

/** A person, then nobody, then the person elsewhere: prints the best confidence per frame, null when lost. */
async function loss(backend: PoseBackend): Promise<void> {
  const img = new Image();
  img.src = q.get('src') ?? '/local/pose.jpg';
  await img.decode();
  const [w, h] = [img.naturalWidth, img.naturalHeight];
  canvas.width = w;
  canvas.height = h;
  const person = () => ctx.drawImage(img, 0, 0);
  const smaller = () => {
    ctx.fillStyle = '#789';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, w * 0.35, h * 0.3, w * 0.6, h * 0.6);
  };
  const grey = () => {
    ctx.fillStyle = '#777';
    ctx.fillRect(0, 0, w, h);
  };
  const empty = () => ctx.drawImage(img, 0, 0, w * 0.22, h, 0, 0, w, h); // sea and sky
  let i = 0;
  for (const [name, paint, count] of [
    ['person', person, 10], ['grey', grey, 40], ['smaller', smaller, 10], ['empty', empty, 40], ['person', person, 10],
  ] as const) {
    const seen: (number | null)[] = [];
    for (let k = 0; k < count; k++) {
      paint();
      const f = await backend.detect(canvas, i++ * 100);
      seen.push(f && Math.round(Math.max(...f.confidence) * 100) / 100);
    }
    log(name, seen);
  }
}

async function soak(backend: PoseBackend): Promise<void> {
  const video = await openVideo(q.get('src') ?? '/local/dance.webm');
  video.loop = true;
  await video.play();
  const start = performance.now();
  const until = start + Number(q.get('minutes') ?? 3) * 60_000;
  let next = 0;
  let n = 0;
  let found = 0;
  let last = -1;
  while (performance.now() < until) {
    if (performance.now() - start >= next) {
      next += 15_000;
      const heap = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
      log('soak', { s: Math.round((performance.now() - start) / 1000), n, found, heapMB: heap && Math.round(heap / 1e6) });
    }
    await new Promise(requestAnimationFrame);
    if (video.currentTime === last) continue;
    last = video.currentTime;
    if (await backend.detect(video, last * 1000)) found++;
    n++;
  }
}

async function main(): Promise<void> {
  const t0 = performance.now();
  const backend = await createBackend();
  log('ready', { ms: Math.round(performance.now() - t0) });
  await { still, clip, soak, loss }[run as 'still' | 'clip' | 'soak' | 'loss'](backend);
  if (run !== 'still') backend.dispose();
}
main().then(() => log('done', 1), (e) => log('error', e instanceof Error ? e.stack ?? e.message : String(e)));
