import { openPk3File, openPk3Url } from './assets/pk3';
import { frameTimes, openClip, type ClipReader } from './pose/clip-reader';
import { createInstantHmrBackend, isWebGpuAvailable } from './pose/instanthmr';
import { assumedFocal } from './pose/coords';
import { CutFinder } from './pose/cuts';
import { Dancer } from './pose/dancer';
import { stepsFor, isShown, type Mode } from './ui/steps';
import { addTooltips } from './ui/tooltips';
import { FACES, RANK_NAMES, type Face } from './render/look';
import { advance, clock, fillGaps, Timeline, toSpans, type Level, type Row } from './ui/timeline';
import { createMediaPipeBackend } from './pose/mediapipe';
import { drawPoseOverlay } from './pose/overlay';
import { PoseSmoother } from './pose/filter';
import { takeToBvh } from './export/bvh';
import { parseBvh, type Motion } from './export/bvh-import';
import { loadTake, storeTake, videoKey } from './export/saved-takes';
import { Page } from './export/page';
import { planLayout } from './export/layout';
import { motionPerformance, takePerformance, type Take, type TakeSettings } from './export/take';
import { renderTake } from './export/video';
import { SoldierScene, type SoldierClass, type Team } from './render/scene';
import { createPictureFit } from './retarget/fit-to-picture';
import { mirrorFrame, REST_FRAME, Retargeter } from './retarget/retargeter';
import { repairFlips } from './retarget/flips';
import { PoseTrack } from './retarget/track';
import eula from './ui/eula.txt?raw';
import { currentPlatform, installHint } from './ui/install-paths';
import type { GameFiles, PoseBackend, PoseFrame, ProgressFn, Skeleton, SkeletonPose, Vec3 } from './types';

const MIRROR_URL = 'https://mirror.etlegacy.com/etmain/pak0.pk3';
const LOCAL_URL = '/local/pak0.pk3';
const IDLE = { first: REST_FRAME, length: 219, fps: 15 };
const ANALYSIS_FPS = 30;

type BackendId = PoseBackend['id'];

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const video = $<HTMLVideoElement>('video');
const overlay = $<HTMLCanvasElement>('overlay');
const teamSelect = $<HTMLSelectElement>('team');
const classSelect = $<HTMLSelectElement>('class');
const mirrorBox = $<HTMLInputElement>('mirror');
const travelBox = $<HTMLInputElement>('travel');
const pitchInput = $<HTMLInputElement>('pitch');
const playButton = $<HTMLButtonElement>('play');
const analyseButton = $<HTMLButtonElement>('analyse');

const scene = new SoldierScene($<HTMLCanvasElement>('stage'));
let files: GameFiles | null = null;
let skeleton: Skeleton | null = null;
let retargeter: Retargeter | null = null;
let pictureFit: ReturnType<typeof createPictureFit> | null = null;
/** Where the soldier last was in the picture, for moments when the fit fails. */
let lastFit: Vec3 = [-160, 0, 0];

let backend: PoseBackend | null = null;
let backendId: BackendId = 'mediapipe';
let source: 'none' | 'camera' | 'video' = 'none';
/** Bumped whenever source or backend changes, so that late async results are dropped. */
let session = 0;
let analysing = false;
type View = 'soldier' | 'side' | 'over';
let view: View = 'soldier';
/** A saved motion that is played instead of detecting anything. */
let motion: { name: string; data: Motion; start: number } | null = null;
/** What the timeline shows besides the poses; `version` grows with every change. */
let analysed: { start: number; end: number } | null = null;
let cuts: number[] = [];
let step = 'part';
/** Part of the video to use, seconds. */
let trim = { start: 0, end: Infinity };
/** Picture being analysed, shown over the paused video. */
let analysisPicture: CanvasImageSource | null = null;
/** The person to follow, when somebody was chosen, and their outline in the picture shown. */
let dancer: Dancer | null = null;
let highlight: CanvasImageSource | null = null;
let choosing = false;
let outlining = false;
let exporting = false;
/** Finished performance that can be saved. */
let take: Take | null = null;
/** Unprocessed detections of the running camera recording. */
let recording: PoseFrame[] | null = null;
let videoFile: File | Blob | null = null;

const smoother = new PoseSmoother();
/** Detections: keyed by clock time when live, by media time once a video has been analysed. */
let track = new PoseTrack();
let trackIsAnalysis = false;
let liveDelay = 50;
let lastSeen = 0;

// ---------- status ----------

let statusTimer = 0;
function status(text: string, options: { progress?: number; error?: boolean; forMs?: number } = {}): void {
  clearTimeout(statusTimer);
  const box = $('status');
  box.hidden = text === '';
  box.classList.toggle('error', options.error ?? false);
  $('status-text').textContent = text;
  const bar = $('status-bar');
  bar.hidden = options.progress === undefined;
  if (options.progress !== undefined) {
    const percent = Math.round(100 * options.progress);
    bar.style.setProperty('--value', `${100 * options.progress}%`);
    bar.setAttribute('aria-valuenow', String(percent));
    bar.firstElementChild!.textContent = `${percent}%`;
  }
  if (options.forMs) statusTimer = window.setTimeout(() => status(''), options.forMs);
}

const progress: ProgressFn = (loaded, total, label) => {
  const mb = (n: number): string => (n / 1e6).toFixed(total < 2e7 ? 1 : 0);
  status(`${label}: ${mb(loaded)} of ${mb(total)} MB`, { progress: total ? loaded / total : 0 });
};

function fail(what: string, error: unknown): void {
  console.error(what, error);
  // Parts of the app are loaded when first needed; they are gone if the site was updated or its server stopped.
  if (error instanceof TypeError && /dynamically imported module|importing a module/i.test(error.message)) {
    status('Part of the app could not be loaded. Check your connection and reload the page.', { error: true });
    return;
  }
  status(`${what} ${error instanceof Error ? error.message : String(error)}`, { error: true });
}

function ask(title: string, text: string): Promise<boolean> {
  const dialog = $<HTMLDialogElement>('confirm');
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise((done) => dialog.addEventListener('close', () => done(dialog.returnValue === 'ok'), { once: true }));
}

// ---------- game files ----------

async function useFiles(open: () => Promise<GameFiles>): Promise<void> {
  const buttons = [$<HTMLButtonElement>('assets-download'), $<HTMLButtonElement>('assets-file')];
  buttons.forEach((b) => (b.disabled = true));
  try {
    status('Loading player models');
    files = await open();
    await loadCharacter();
    $('setup').hidden = true;
    $('panel').hidden = false;
    status('');
  } catch (e) {
    files = null;
    fail('Could not load the player models.', e);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
    updateSetup();
  }
}

let characterLoad: Promise<void> = Promise.resolve();
function loadCharacter(): Promise<void> {
  characterLoad = characterLoad
    .catch(() => undefined)
    .then(async () => {
      if (!files) return;
      const next = await scene.loadCharacter(files, teamSelect.value as Team, classSelect.value as SoldierClass, progress);
      shown = null; // the new soldier takes the current pose, also while paused
      if (!skeleton) {
        skeleton = next;
        retargeter = new Retargeter(next);
        pictureFit = createPictureFit(next);
        applySettings();
      }
    });
  return characterLoad;
}

// ---------- pose backend ----------

async function ensureBackend(): Promise<PoseBackend | null> {
  if (backend?.id === backendId) return backend;
  const mine = session;
  const id = backendId;
  backend?.dispose();
  backend = null;
  status('Preparing pose detection');
  const next = id === 'mediapipe'
    ? await createMediaPipeBackend({ onProgress: progress })
    : await createInstantHmrBackend({ onProgress: progress });
  if (mine !== session || id !== backendId) {
    next.dispose();
    return null;
  }
  backend = next;
  status('');
  return next;
}

function resetMotion(): void {
  if (source === 'video') take = null;
  smoother.reset();
  retargeter?.reset();
  track = new PoseTrack(); // a saved take may still use the old one
  trackIsAnalysis = false;
  analysed = null;
}

async function startDetection(): Promise<void> {
  const mine = ++session;
  analysing = false;
  recording = null;
  resetMotion();
  updateControls();
  if (source === 'none' || motion) return;
  try {
    const active = await ensureBackend();
    if (!active || mine !== session) return;
    active.reset();
    lastSeen = performance.now();
    void detectLoop(active, mine);
  } catch (e) {
    if (mine === session) fail('Pose detection could not start.', e);
  }
}

/** What only works with the whole performance at hand: undo front/back mistakes, then smooth. */
function cleanUp(raw: PoseFrame[]): PoseTrack {
  const result = new PoseTrack();
  const smooth = new PoseSmoother();
  for (const frame of repairFlips(raw).frames) result.add(smooth.push(frame));
  return result;
}

function nextVideoFrame(): Promise<number> {
  return new Promise((done) => {
    video.requestVideoFrameCallback((_, info) => done(info.mediaTime));
  });
}

async function detectLoop(active: PoseBackend, mine: number): Promise<void> {
  let lastMedia = -1;
  while (mine === session) {
    const media = await nextVideoFrame();
    if (mine !== session) return;
    if (analysing || exporting || trackIsAnalysis || motion) continue;
    if (media < lastMedia - 0.05 || media > lastMedia + 1.5) {
      active.reset(); // looped or sought
      resetMotion();
    }
    lastMedia = media;
    const started = performance.now();
    try {
      const found = await active.detect(video, started);
      if (mine !== session || analysing) continue;
      if (found) {
        track.add(smoother.push(found));
        recording?.push(found);
        lastSeen = performance.now();
      }
    } catch (e) {
      if (mine === session) fail('Pose detection stopped.', e);
      return;
    }
    // Show poses slightly late so there is always a newer one to interpolate towards.
    const took = performance.now() - started + 20;
    liveDelay += (Math.min(400, took * 1.5) - liveDelay) * 0.1;
  }
}

/** Steps through the whole clip at a fixed rate; playback then samples the result. */
async function analyseVideo(play = true): Promise<void> {
  stopChoosing();
  const mine = ++session;
  analysing = true;
  resetMotion();
  updateControls();
  video.pause();
  let clip: ClipReader | null = null;
  try {
    const active = await ensureBackend();
    if (!active || mine !== session) return;
    active.reset();
    clip = (videoFile && (await openClip(videoFile))) ?? seekingReader();
    if (dancer?.chosen && !dancer.covers(trim.start, trim.end)) {
      const length = Math.min(trim.end, clip.durationSeconds || video.duration) - trim.start;
      const began = performance.now();
      await dancer.follow(clip, trim.start, trim.end, (at, picture, outline) => {
        if (mine !== session) return false;
        if (picture !== video) analysisPicture = picture;
        highlight = outline;
        const done = Math.min(1, (at - trim.start) / length);
        const left = ((performance.now() - began) / 1000) * (1 / Math.max(done, 0.001) - 1);
        status(`Following the dancer: ${Math.round(100 * done)}%${done > 0.05 ? `, about ${clock(left).replace(/\.\d$/, '')} left` : ''}`, { progress: done });
        return true;
      });
      if (mine !== session) return;
      highlight = null;
    }
    const raw: PoseFrame[] = [];
    const finder = new CutFinder();
    let seconds = 0;
    let n = 0;
    analysed = { start: trim.start, end: trim.start };
    cuts = finder.cuts;
    for await (const { source: picture, timeMs } of clip.frames(ANALYSIS_FPS, trim.start, trim.end)) {
      if (mine !== session) return;
      const seen = dancer?.chosen ? dancer.only(picture as HTMLCanvasElement, timeMs / 1000, [video.videoWidth, video.videoHeight]) : picture;
      if (seen && dancer?.moved) {
        active.reset();
        dancer.moved = false;
      }
      let frame = seen && (await active.detect(seen, timeMs));
      if (mine !== session) return;
      if (frame && dancer?.chosen) {
        frame = dancer.accept(frame);
        if (!frame) active.reset(); // it follows somebody else: look again
      }
      if (n++ % 3 === 0) finder.add(picture, timeMs / 1000);
      analysed = { start: trim.start, end: timeMs / 1000 };
      if (picture !== video) analysisPicture = picture;
      if (frame) {
        track.add(smoother.push(frame)); // preview while it runs
        raw.push(frame);
      }
      seconds = Math.min(trim.end, clip.durationSeconds) - trim.start;
      const done = Math.min(1, (timeMs / 1000 - trim.start) / seconds);
      status(`Analysing video: ${Math.round(100 * done)}%`, { progress: done });
    }
    finder.finish();
    const count = Math.max(1, Math.floor(seconds * ANALYSIS_FPS));
    const found = raw.length;
    if (!found) throw new Error('Nobody was found in it.');
    track = cleanUp(raw);
    trackIsAnalysis = true;
    analysed = { start: trim.start, end: trim.start + seconds };
    take = { name: videoName(), track, startMs: trim.start * 1000, durationMs: seconds * 1000, source: videoFile };
    if (videoFile) {
      void storeTake({ key: videoKey(videoFile), start: trim.start, end: trim.end, seconds, frames: track.all(), cuts, savedAt: Date.now() });
    }
    retargeter?.reset();
    status(`Done: a person was found in ${Math.round((100 * found) / count)}% of the video.`, { forMs: 5000 });
    video.currentTime = trim.start;
    if (step === 'detect') goTo('adjust');
    if (play) await video.play();
  } catch (e) {
    if (mine === session) {
      await startDetection(); // go back to following the video live
      fail('Could not analyse the video.', e);
    }
  } finally {
    clip?.close();
    if (mine === session) analysisPicture = highlight = null;
    if (mine === session) {
      analysing = false;
      updateControls();
    }
  }
}

/** For files the direct reader cannot decode. */
function seekingReader(): ClipReader {
  const reader: ClipReader = {
    durationSeconds: 0,
    async *frames(fps, from, to) {
      // Browser recordings often lack a length; seeking past the end makes the browser find it.
      if (video.duration === Infinity) await seekTo(1e7);
      if (!Number.isFinite(video.duration)) throw new Error('This video does not report its length.');
      reader.durationSeconds = video.duration;
      for (const t of frameTimes(fps, from, Math.min(to, video.duration))) {
        await seekTo(t);
        yield { source: video, timeMs: t * 1000 };
      }
    },
    close: () => undefined,
  };
  return reader;
}

function seekTo(t: number): Promise<void> {
  return new Promise((done, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      video.removeEventListener('seeked', ok);
      video.removeEventListener('error', bad);
    };
    const ok = (): void => (cleanup(), done());
    const bad = (): void => (cleanup(), reject(new Error('The video could not be read.')));
    const timer = setTimeout(bad, 15000);
    video.addEventListener('seeked', ok);
    video.addEventListener('error', bad);
    video.currentTime = t;
  });
}

// ---------- sources ----------

let objectUrl: string | null = null;
function closeSource(): void {
  stopChoosing();
  dancer?.dispose();
  dancer = null;
  session++;
  status('');
  source = 'none';
  analysed = null;
  cuts = [];
  take = null;
  recording = null;
  videoFile = null;
  if (video.srcObject instanceof MediaStream) video.srcObject.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
  video.removeAttribute('src');
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
  overlay.width = overlay.height = 0; // no skeleton of what was closed
}

async function openCamera(): Promise<void> {
  try {
    if (!navigator.mediaDevices) throw new Error('Camera access needs https or localhost.');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: 'user' },
    });
    closeSource();
    video.srcObject = stream;
    await video.play();
    source = 'camera';
    step = 'detect';
    mirrorBox.checked = true;
    applySettings();
    await startDetection();
  } catch (e) {
    fail('Could not open the camera.', e);
  }
}

async function openVideo(file: Blob): Promise<void> {
  closeSource();
  step = motion ? step : 'part';
  timeline.showNext();
  videoFile = file;
  trim = { start: 0, end: Infinity };
  objectUrl = URL.createObjectURL(file);
  video.src = objectUrl;
  try {
    await video.play();
    source = 'video';
    mirrorBox.checked = false;
    applySettings();
    if (motion || !(await restoreTake())) await startDetection();
    if (motion) alignMotion();
  } catch (e) {
    fail('Could not play this video.', e);
  }
}

/** Brings back what was analysed in this video last time. */
async function restoreTake(): Promise<boolean> {
  const file = videoFile;
  const saved = file && (await loadTake(videoKey(file)));
  if (!saved || file !== videoFile || !saved.frames.length) return false;
  session++;
  resetMotion();
  trim = { start: saved.start, end: saved.end };
  saved.frames.forEach((f) => track.add(f));
  trackIsAnalysis = true;
  analysed = { start: saved.start, end: saved.start + saved.seconds };
  cuts = saved.cuts ?? [];
  step = 'adjust';
  take = { name: videoName(), track, startMs: saved.start * 1000, durationMs: saved.seconds * 1000, source: file };
  video.currentTime = trim.start;
  updateControls();
  status('Using your earlier analysis of this video. "Analyse again" replaces it.', { forMs: 7000 });
  return true;
}

// ---------- opened motions ----------

async function openMotion(file: File): Promise<void> {
  if (!skeleton) return;
  try {
    status('Reading the motion');
    const data = parseBvh(await file.text(), skeleton);
    // Files saved by this app carry their place in the video in the name: "dance@270.9s.bvh".
    const start = data.sync?.start ?? Number(/@(\d+(?:\.\d+)?)s/.exec(file.name)?.[1] ?? NaN);
    motion = { name: file.name, data, start };
    step = 'motion';
    if (source !== 'video') trim = { start: 0, end: Infinity };
    Object.assign(solo, { time: 0, playing: true });
    timeline.showNext();
    session++; // stops detection
    analysing = false;
    recording = null;
    resetMotion();
    alignMotion();
    status('');
  } catch (e) {
    fail('Could not open this motion.', e);
  }
}

/** Where to start when the file does not say: at the chosen part, unless the motion covers nearly the whole video: then usually only the beginning was cut off. */
function alignMotion(): void {
  if (!motion) return;
  if (Number.isNaN(motion.start) && source === 'video') {
    motion.start = motion.data.durationSeconds > video.duration * 0.9 ? Math.max(0, video.duration - motion.data.durationSeconds) : trim.start;
  }
  if (motion.data.sync && source === 'video') {
    mirrorBox.checked = motion.data.sync.mirror;
    applySettings();
  }
  const start = motion.start || 0;
  $<HTMLInputElement>('motion-start').value = String(Math.round(start * 10) / 10);
  if (source === 'video') {
    trim = { start, end: Math.min(start + motion.data.durationSeconds, video.duration) };
    video.currentTime = start;
  }
  updateControls();
}

function closeMotion(): void {
  timeline.showNext();
  motion = null;
  step = 'part';
  trim = { start: 0, end: Infinity };
  updateControls();
  void (async () => {
    if (source !== 'video' || !(await restoreTake())) await startDetection();
  })();
}

// ---------- choosing the dancer ----------

function startChoosing(): void {
  if (source !== 'video') return;
  choosing = true;
  video.pause();
  document.body.classList.add('choosing');
  if (view !== 'over') setView('over');
  updateControls();
  void showChosen();
}

function stopChoosing(): void {
  if (!choosing) return;
  choosing = false;
  highlight = null;
  document.body.classList.remove('choosing');
  status('');
  updateControls();
}

/** Shows who would be followed at the current position, so that it can be corrected there. */
async function showChosen(): Promise<void> {
  if (!choosing || outlining || !dancer?.chosen || !video.paused || video.seeking) return;
  const [who, at] = [dancer, video.currentTime];
  outlining = true;
  status('Looking for the dancer here');
  try {
    const found = await who.peek(video);
    if (choosing && who === dancer && video.currentTime === at && video.paused) {
      highlight = found;
      status(found ? '' : 'The dancer was not found here. If they are in view, click them.');
    }
  } catch (e) {
    if (who === dancer) fail('Could not look for the dancer.', e);
  } finally {
    outlining = false;
    updateControls();
  }
  if (video.currentTime !== at) void showChosen(); // moved on meanwhile
}

async function chooseAt(event: MouseEvent): Promise<void> {
  if (!choosing || outlining || !video.videoWidth) return;
  const box = $('preview').getBoundingClientRect();
  const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
  let x = 0.5 + (event.clientX - box.left - box.width / 2) / (video.videoWidth * scale);
  const y = 0.5 + (event.clientY - box.top - box.height / 2) / (video.videoHeight * scale);
  if (x < 0 || x >= 1 || y < 0 || y >= 1) return;
  if (mirrorBox.checked) x = 1 - x;
  const file = videoFile;
  outlining = true;
  updateControls(); // analysing has to wait for the outline
  video.pause();
  try {
    if (!dancer) {
      if (!(await isWebGpuAvailable())) throw new Error('This needs WebGPU, which this browser does not offer.');
      const loaded = await Dancer.load(progress);
      if (file !== videoFile) return loaded.dispose();
      dancer = loaded;
    }
    status('Finding the outline');
    const found = await dancer.click(video, [video.videoWidth, video.videoHeight], video.currentTime, x, y);
    if (file !== videoFile) return;
    take = null; // made without this choice
    if (!choosing) return;
    highlight = found;
    if (!found) status('Nothing found there. Try another spot.');
    else if (dancer.guessed) status('No whole person was recognised there. If the highlight is not the dancer, press "Start over" and click the middle of the body, or try a moment where they stand.', { forMs: 12000 });
    else status('');
  } catch (e) {
    if (file === videoFile) fail('Could not find the dancer.', e);
  } finally {
    outlining = false;
    updateControls();
  }
}

// ---------- steps ----------

function mode(): Mode {
  if (motion) return 'motion';
  return source === 'none' ? 'start' : source;
}

// An opened motion or a camera recording plays by itself: there is no video to follow.

const solo = { time: 0, playing: true, last: 0 };
/** A finished camera recording that is looked at before saving. */
let recorded: Take | null = null;
const isReview = (): boolean => source === 'camera' && !motion && !!recorded && !!take && !recording && step === 'save';
const isSolo = (): boolean => (!!motion && source !== 'video') || isReview();
/** Length of what the timeline shows, seconds; NaN when there is nothing. */
const playLength = (): number => (source === 'video' ? video.duration : motion ? motion.data.durationSeconds : isReview() ? recorded!.durationMs / 1000 : NaN);
const isPlaying = (): boolean => (isSolo() ? solo.playing : !video.paused);

function goTo(next: string): void {
  if (next !== 'dancer') stopChoosing();
  step = next;
  updateControls();
}

/** Shows the controls of the current step only. */
function showStep(): void {
  const now = mode();
  const steps = stepsFor(now);
  if (steps.length && !steps.some((s) => s.id === step)) step = steps[0]!.id;
  document.querySelectorAll<HTMLElement>('#panel [data-in]').forEach((e) => e.classList.toggle('off', !isShown(e.dataset.in!, now, step)));
  $('mode-name').textContent = now === 'camera' ? 'Live camera' : now === 'motion' ? 'Saved motion' : videoName();
  const at = steps.findIndex((s) => s.id === step);
  const done: Record<string, boolean> = { part: trim.start > 0 || trim.end < Infinity, dancer: !!dancer?.chosen, detect: trackIsAnalysis || !!take };
  const nav = $('steps');
  if (nav.childElementCount !== steps.length || nav.dataset.mode !== now) {
    nav.dataset.mode = now;
    nav.replaceChildren(...steps.map((s, i) => {
      const b = document.createElement('button');
      b.className = 'gs-btn';
      b.textContent = `${i + 1} ${s.name}`;
      b.title = s.tip;
      b.addEventListener('click', () => goTo(s.id));
      return b;
    }));
    addTooltips(nav);
  }
  nav.querySelectorAll('button').forEach((b, i) => {
    const s = steps[i]!;
    b.classList.toggle('done', !!done[s.id]);
    b.disabled = outlining;
    if (i === at) b.setAttribute('aria-current', 'step');
    else b.removeAttribute('aria-current');
  });
  $<HTMLButtonElement>('back').disabled = at <= 0 || outlining;
  $<HTMLButtonElement>('next').disabled = outlining;
  const next = steps[at + 1];
  $('next').hidden = !next;
  $('next').textContent = !next ? '' : outlining ? 'Finding the outline' : step === 'dancer' && !dancer?.chosen ? 'Skip: only one person' : `Next: ${next.name}`;
  $('timebar').hidden = !(source === 'video' || isSolo()) || $('panel').hidden;
  layout();
}

// ---------- timeline ----------

const timeline = new Timeline($<HTMLCanvasElement>('timeline'), $('time-note'), {
  seek(seconds) {
    if (isSolo()) {
      solo.time = seconds;
      return;
    }
    wantedTime = seconds;
    if (!video.seeking) video.currentTime = seconds;
  },
  trim(part) {
    setTrim(part);
    // Dragging leaves the position at the end that was moved; go on playing inside the part.
    if (!isPlaying() || (isSolo() ? solo.time : wantedTime ?? video.currentTime) < trim.end - 0.05) return;
    if (isSolo()) solo.time = trim.start;
    else video.currentTime = wantedTime = trim.start;
  },
});
/** Where a drag has got to while the video was still seeking. */
let wantedTime: number | null = null;
video.addEventListener('seeked', () => {
  if (wantedTime !== null && Math.abs(video.currentTime - wantedTime) > 0.01) video.currentTime = wantedTime;
  wantedTime = null;
});

let rows: Row[] = [];
let rowsVersion = 0;
let rowsBuilt = 0;
const BODY = [5, 6, 7, 8, 9, 10, 17, 18, 19, 20, 21, 22]; // shoulders to wrists, hips to ankles

function buildRows(): void {
  rows = [];
  if (motion) {
    const { data } = motion;
    const start = isSolo() ? 0 : motion.start || 0;
    rows.push({ label: 'Motion', spans: [{ from: start, to: start + data.durationSeconds, level: 'good' }], empty: 'none here', names: { good: 'the opened file covers this', unsure: '', missing: '' } });
    if (data.sync && !isSolo()) {
      const { place } = data.sync;
      const step = data.durationSeconds / Math.max(1, place.length / 3);
      const samples = Array.from({ length: place.length / 3 }, (_, i) => ({ time: start + (i + 0.5) * step, level: (Number.isNaN(place[i * 3]!) ? 'missing' : 'good') as Level }));
      rows.push({ label: 'Position', spans: toSpans(samples, step), empty: 'none here', names: { good: 'known, so "On the video" fits', unsure: '', missing: 'unknown, the last one is kept' } });
    }
    return;
  }
  if (isReview()) {
    const { track: moves, startMs, durationMs } = recorded!;
    const samples = moves.all().map((f) => ({ time: (f.timeMs - startMs) / 1000, level: 'good' as Level }));
    rows.push({ label: 'Pose', spans: fillGaps(toSpans(samples, 0.25), { from: 0, to: durationMs / 1000 }, 'missing'), empty: '', names: { good: 'found', unsure: '', missing: 'nobody found' } });
    return;
  }
  const frames = analysed ? track.all() : [];
  const samples = frames.map((f) => {
    const sure = BODY.reduce((sum, i) => sum + f.confidence[i]!, 0) / BODY.length;
    return { time: f.timeMs / 1000, level: (sure > 0.6 ? 'good' : 'unsure') as Level };
  });
  rows.push({
    label: 'Pose',
    spans: analysed ? fillGaps(toSpans(samples, 1 / ANALYSIS_FPS), { from: analysed.start, to: analysed.end }, 'missing') : [],
    empty: 'not analysed yet',
    names: { good: 'found', unsure: 'found, but parts of the body are guessed', missing: 'nobody found' },
  });
  if (dancer?.chosen) {
    rows.push({ label: 'Dancer', spans: dancer.presence(), empty: 'not looked for yet', names: { good: 'in view', unsure: '', missing: 'not in view' } });
  }
}

function updateTimeline(now: number): void {
  const duration = playLength();
  if (!Number.isFinite(duration)) return;
  if (now - rowsBuilt > 400) {
    rowsBuilt = now;
    const before = JSON.stringify([rows, cuts]);
    buildRows();
    if (JSON.stringify([rows, cuts]) !== before) rowsVersion++;
    const height = `${Timeline.height(rows.length)}px`;
    const canvas = $('timeline');
    if (canvas.style.height !== height) {
      canvas.style.height = height;
      layout();
    }
  }
  timeline.update(
    {
      duration, time: isSolo() ? solo.time : analysing && analysed ? analysed.end : wantedTime ?? video.currentTime, trim, rows,
      clicks: motion ? [] : dancer?.moments ?? [], cuts: motion ? [] : cuts, locked: analysing || exporting,
    },
    rowsVersion, isPlaying(),
  );
}

// ---------- views ----------

function setView(next: View): void {
  view = next;
  // Moving a playing <video> within one task does not interrupt it.
  const preview = $('preview');
  if (view === 'soldier') $('views').after(preview);
  else $('big-preview').append(preview);
  document.querySelectorAll<HTMLButtonElement>('#views button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
  $('opacity-row').hidden = view !== 'over';
  layout();
}

/** Area not covered by the panel, and the part of it that shows the video. */
// ---------- final preview ----------

const finalCanvas = $<HTMLCanvasElement>('final-picture');
let finalPage: Page | null = null;
let finalKey = '';

/** The last step shows exactly what will be saved, once there is something to save. */
function previewing(): boolean {
  return step === 'save' && !analysing && !exporting && !recording && (!!motion || (!!take && source !== 'none'));
}

const sideBySide = (): boolean => source === 'video' && $<HTMLSelectElement>('save-layout').value === 'side';

/** Sets the stage up for the preview, or back; cheap when nothing changed. */
function preparePreview(): void {
  const on = previewing();
  video.muted = !(on && source === 'video' && $<HTMLInputElement>('save-listen').checked);
  if (!on) {
    if (finalPage) {
      finalPage = null;
      finalKey = '';
      document.body.classList.remove('final');
      scene.endCapture();
      layout();
    }
    return;
  }
  const area = $('final').getBoundingClientRect();
  const options = {
    aspect: sideBySide() && video.videoWidth ? video.videoWidth / video.videoHeight : null,
    caption: $<HTMLInputElement>('save-caption').value,
    transparent: $<HTMLInputElement>('save-transparent').checked,
  };
  const key = JSON.stringify([area.width, area.height, devicePixelRatio, options]);
  if (finalPage && key === finalKey) return;
  finalKey = key;
  scene.setVideoView(null);
  const { width, height } = planLayout(options.aspect, options.caption.trim() !== '');
  const fit = Math.max(0.05, Math.min((area.width - 32) / width, (area.height - 32) / height));
  const scale = Math.min(1, fit * devicePixelRatio);
  finalPage = new Page(finalCanvas, options, scale);
  finalCanvas.style.width = `${width * fit}px`;
  finalCanvas.style.height = `${height * fit}px`;
  finalCanvas.classList.toggle('see-through', options.transparent);
  const { soldier } = finalPage.layout;
  scene.beginCapture(Math.round(soldier.width * scale), Math.round(soldier.height * scale), options.transparent);
  document.body.classList.add('final');
}

function layout(): void {
  const panel = $('panel').getBoundingClientRect();
  if (!panel.width) return;
  const below = panel.width > innerWidth * 0.7;
  const width = below ? innerWidth : panel.left;
  const bar = $('timebar');
  bar.style.width = `${width}px`;
  const barHeight = bar.offsetHeight; // 0 while hidden
  bar.style.bottom = below ? `${innerHeight - panel.top + 6}px` : '0';
  document.body.style.setProperty('--timebar', `${barHeight}px`);
  const height = (below ? panel.top - (barHeight && 6) : innerHeight) - barHeight;
  const box = $('big-preview').style;
  box.left = box.top = '0';
  box.width = `${view === 'side' ? width / 2 : width}px`;
  box.height = `${height}px`;
  Object.assign($('final').style, { width: `${width}px`, height: `${height}px` });
  scene.setInset(innerWidth - width, innerHeight - height, view === 'side' ? width / 2 : 0);
  $('stage').style.opacity = view === 'over' ? String(Number($<HTMLInputElement>('opacity').value) / 100) : '';
}

/** The opened motion belongs to the open video, as far as one can tell (it may have been renamed or converted). */
function motionFits(): boolean {
  const made = motion?.data.sync?.video;
  return !!made && (videoFile?.size === made.bytes || Math.abs(video.duration - made.seconds) < 0.5);
}

/** The soldier can only be put onto the dancer when the detection or the motion file says where the dancer is. */
function onVideo(): boolean {
  return !previewing() && view === 'over' && source !== 'none' && (!motion || motionFits()) && video.videoWidth > 0;
}

function updateVideoView(): void {
  if (!onVideo()) return scene.setVideoView(null);
  const box = $('big-preview').getBoundingClientRect();
  const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  scene.setVideoView({
    left: box.left + (box.width - width) / 2,
    top: box.top + (box.height - height) / 2,
    width,
    height,
    fov: (2 * Math.atan(video.videoHeight / 2 / assumedFocal(video.videoWidth, video.videoHeight)) * 180) / Math.PI,
  });
}

/** Offset that puts the soldier onto the dancer in the picture. */
function filmedPosition(pose: SkeletonPose, frame: PoseFrame): Vec3 | null {
  const { videoWidth: w, videoHeight: h } = video;
  return pictureFit?.(pose, frame, assumedFocal(w, h) / h, w / h) ?? null;
}

// ---------- controls ----------

function applySettings(): void {
  $('preview').classList.toggle('mirrored', mirrorBox.checked);
  $('pitch-value').textContent = `${pitchInput.value}°`;
  if (!retargeter) return;
  retargeter.cameraPitch = view === 'over' ? 0 : (Number(pitchInput.value) * Math.PI) / 180;
  retargeter.rootMotion = travelBox.checked;
}

function motionHint(): string {
  const made = motion?.data.sync?.video;
  if (source !== 'video') return made ? `Made from "${made.name}". Open that video to compare them.` : 'Open the original video to compare them.';
  if (!made) return 'If the soldier is early or late, adjust the start. This file does not say where the dancer is in the picture, so use "Side by side".';
  return motionFits() ? 'Lined up with this video.' : `This seems to be another video. The motion was made from "${made.name}".`;
}


function setTrim(next: typeof trim): void {
  trim = next;
  if (isReview()) {
    const { durationMs, startMs } = recorded!;
    take = { ...recorded!, startMs: startMs + trim.start * 1000, durationMs: Math.min(trim.end * 1000, durationMs) - trim.start * 1000 };
    return updateControls();
  }
  if (step === 'save' && trackIsAnalysis && analysed) {
    // The last step only cuts: going beyond what is analysed would throw the analysis away.
    const start = Math.min(Math.max(trim.start, analysed.start), analysed.end - 0.2);
    if (trim.start < analysed.start - 0.02 || Math.min(trim.end, video.duration) > analysed.end + 0.05) {
      status('Only the analysed part can be used here. For more, go to "Part" and analyse again.', { forMs: 6000 });
    }
    trim = { start, end: Math.max(start + 0.2, Math.min(trim.end, analysed.end)) };
  }
  const end = Math.min(trim.end, video.duration);
  if (trackIsAnalysis && analysed && take && trim.start >= analysed.start - 0.02 && end <= analysed.end + 0.05) {
    // a smaller part of what is analysed already
    take = { ...take, startMs: trim.start * 1000, durationMs: (end - trim.start) * 1000 };
    updateControls();
  } else {
    const lost = trackIsAnalysis && !motion;
    void startDetection(); // an analysis of another part is no longer valid
    if (lost) status('The new part is not analysed yet: go to "Analyse".', { forMs: 7000 });
  }
}

function updateControls(): void {
  $('preview-empty').hidden = source !== 'none';
  showStep();
  const trimmed = trim.start > 0 || trim.end < Infinity;
  analyseButton.hidden = source !== 'video' || !!motion;
  analyseButton.textContent = trackIsAnalysis ? 'Analyse again' : 'Analyse';
  analyseButton.disabled = analysing || exporting || outlining;
  const busy = analysing || exporting;
  $('dancer').hidden = source !== 'video' || !!motion;
  $('choose').textContent = choosing ? 'Done' : dancer?.chosen ? 'Change dancer' : 'Choose dancer';
  $<HTMLButtonElement>('choose').disabled = $<HTMLButtonElement>('everyone').disabled = busy || outlining;
  $('everyone').hidden = !dancer?.chosen;
  $('dancer-hint').textContent = choosing
    ? dancer?.chosen
      ? 'Move the slider to check other moments. If somebody else lights up, click the right dancer there. Click missing parts to add them, highlighted parts to remove them.'
      : 'Move the slider to any moment where the dancer is easy to see, then click them. They are followed from there in both directions.'
    : dancer?.chosen
      ? 'Only the chosen dancer is used when you analyse.'
      : 'For videos with several people. Needs WebGPU, 65 MB.';
  $('motion').hidden = !motion;
  $('motion-start-row').hidden = source !== 'video';
  if (motion) {
    $('motion-name').textContent = motion.name;
    $('motion-hint').textContent = `${motion.data.durationSeconds.toFixed(1)} seconds. ${motionHint()}`;
  }
  $<HTMLButtonElement>('trim-start').disabled = $<HTMLButtonElement>('trim-end').disabled = busy;
  $<HTMLButtonElement>('trim-reset').disabled = busy || !trimmed;
  playButton.disabled = busy;
  playButton.textContent = isPlaying() ? 'Pause' : 'Play';
  $<HTMLButtonElement>('restart').disabled = busy;
  $('motion-video').hidden = source === 'video';
  $('detect-hint').textContent = source === 'camera'
    ? 'The soldier follows you now. Step back until your whole body is in the picture.'
    : trackIsAnalysis
      ? 'This part is analysed. Analyse again after changing the dancer or the mode.'
      : `${trimmed ? 'The chosen part' : 'The whole video'} is gone through frame by frame. Until then, the soldier only follows roughly.`;
  for (const id of ['camera', 'open-video', 'team', 'class', 'mirror', 'travel', 'pitch']) $<HTMLInputElement>(id).disabled = exporting;
  document.querySelectorAll<HTMLInputElement>('input[name=backend]').forEach((r) => (r.disabled = busy));
  const record = $<HTMLButtonElement>('record');
  record.hidden = source !== 'camera';
  record.disabled = busy;
  record.textContent = recording ? 'Stop recording' : take ? 'Record again' : 'Start recording';
  $<HTMLSelectElement>('save-layout').disabled = busy || source !== 'video';
  $<HTMLInputElement>('save-caption').disabled = $<HTMLInputElement>('save-transparent').disabled = exporting;
  $('save-listen-row').hidden = source !== 'video';
  $('cut-hint').hidden = !previewing();
  $('save-sync-row').hidden = source !== 'video' || !!motion;
  const canSave = !busy && !outlining && !recording && (source === 'video' || !!take || !!motion);
  $<HTMLButtonElement>('save-video').disabled = !canSave;
  $<HTMLButtonElement>('save-bvh').disabled = !canSave || !!motion; // it is a file already
  $('save-hint').textContent = motion
    ? source === 'video'
      ? `Films ${trimmed ? 'the chosen part of ' : ''}the opened motion, with the sound of the video.`
      : `Films ${trimmed ? 'the chosen part of ' : ''}the opened motion. For sound and side by side, open the original video too.`
    : recording
    ? 'Recording your moves. The camera picture itself is not saved.'
    : source === 'video' && !take
      ? `The ${trimmed ? 'chosen part' : 'whole video'} is analysed first. Then you see a preview here.`
      : take
        ? `Ready: ${(take.durationMs / 1000).toFixed(1)} seconds.`
        : 'Open a video or record from the camera first.';
}

// ---------- first screen ----------

const EULA_KEY = 'et-eula-accepted';
const eulaBox = $<HTMLInputElement>('eula-accept');
function updateSetup(): void {
  $<HTMLButtonElement>('assets-download').disabled = !eulaBox.checked;
}
$('eula').textContent = eula;
eulaBox.addEventListener('change', updateSetup);
const downloadModels = (): Promise<void> => useFiles(() => openPk3Url(MIRROR_URL, progress));
$('assets-download').addEventListener('click', () => {
  if (!eulaBox.checked) return;
  localStorage.setItem(EULA_KEY, new Date().toISOString());
  void downloadModels();
});

const hint = installHint(currentPlatform());
$('path-hint').hidden = !hint;
if (hint) {
  $('path').textContent = hint.path;
  $('path-how').textContent = hint.how;
  $('path-others').replaceChildren(
    ...hint.others.map((path) => Object.assign(document.createElement('li'), { textContent: path })),
  );
  $('path-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(hint.path);
      $('path-copy').textContent = 'Copied';
    } catch {
      getSelection()?.selectAllChildren($('path')); // clipboard refused: leave it selected for Ctrl+C
    }
  });
}

$('assets-file').addEventListener('click', () => $('pak-input').click());
$<HTMLInputElement>('pak-input').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = ''; // so that the same file can be picked again after an error
  if (file) void useFiles(() => openPk3File(file));
});
$('camera').addEventListener('click', () => {
  motion = null;
  void openCamera();
});
$('open-motion').addEventListener('click', () => $('motion-input').click());
$<HTMLInputElement>('motion-input').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void openMotion(file);
});
$('motion-close').addEventListener('click', closeMotion);
$<HTMLInputElement>('motion-start').addEventListener('change', (e) => {
  if (!motion) return;
  motion.start = Math.max(0, Number((e.target as HTMLInputElement).value) || 0);
  alignMotion();
});
document.querySelectorAll<HTMLButtonElement>('#views button').forEach((b) => b.addEventListener('click', () => {
  setView(b.dataset.view as View);
  applySettings();
  shown = null; // pose him again even while paused
}));
$('save-transparent').addEventListener('change', () => {
  $('transparent-hint').hidden = !$<HTMLInputElement>('save-transparent').checked;
});
$('choose').addEventListener('click', () => (choosing ? stopChoosing() : startChoosing()));
$('everyone').addEventListener('click', () => {
  dancer?.dispose();
  dancer = null;
  highlight = null;
  updateControls();
});
$('preview').addEventListener('click', (e) => void chooseAt(e));
for (const event of ['seeking', 'play'] as const) {
  video.addEventListener(event, () => {
    if (choosing) highlight = null; // it belongs to another picture
  });
}
for (const event of ['seeked', 'pause'] as const) video.addEventListener(event, () => void showChosen());
$('opacity').addEventListener('input', layout);
$('speed').addEventListener('change', () => (video.playbackRate = Number($<HTMLSelectElement>('speed').value)));
video.addEventListener('loadeddata', () => {
  if (source !== 'camera') video.playbackRate = Number($<HTMLSelectElement>('speed').value);
});
$('open-video').addEventListener('click', () => $('video-input').click());
$<HTMLInputElement>('video-input').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void openVideo(file);
});
/** The menus take the colours of the soldier's team, as in the game. */
function showTeam(): void {
  document.body.dataset.team = teamSelect.value === 'allied' ? 'allies' : 'axis';
  timeline.restyle();
}
teamSelect.addEventListener('change', showTeam);

const lookInputs = {
  helmet: $<HTMLButtonElement>('helmet'), backpack: $<HTMLButtonElement>('backpack'), stolenUniform: $<HTMLButtonElement>('stolen-uniform'),
  rank: $<HTMLSelectElement>('rank'), blood: $<HTMLSelectElement>('blood'), face: $<HTMLSelectElement>('face'),
};
for (const [value, { name }] of Object.entries(FACES)) lookInputs.face.add(new Option(name, value));
/** Each team has its own names for the ranks. */
function nameRanks(): void {
  const { rank } = lookInputs;
  const chosen = rank.value || '1';
  rank.replaceChildren(...RANK_NAMES[teamSelect.value as Team].map((name, i) => new Option(i ? name : 'No badge', String(i + 1))));
  rank.value = chosen;
}
const isYes = (button: HTMLButtonElement): boolean => button.textContent === 'Yes';
function showLook(): void {
  const { helmet, backpack, stolenUniform, rank, blood, face } = lookInputs;
  backpack.disabled = classSelect.value === 'cvops'; // has none
  rank.disabled = !isYes(helmet); // the badge is on it
  scene.setLook({
    helmet: isYes(helmet), backpack: isYes(backpack), stolenUniform: isYes(stolenUniform),
    rank: Number(rank.value), blood: Number(blood.value), face: face.value as Face,
  });
}
teamSelect.addEventListener('change', nameRanks);
for (const input of [classSelect, ...Object.values(lookInputs)]) input.addEventListener(input instanceof HTMLButtonElement ? 'gs-change' : 'change', showLook);
nameRanks();
showLook(); // the browser may restore the menus after a reload
showTeam();
void document.fonts.load('700 12px "Courier Prime"').then(() => timeline.restyle());
addTooltips(document);

for (const select of [teamSelect, classSelect]) {
  select.addEventListener('change', () => void loadCharacter().then(() => status('')).catch((e) => fail('Could not load this soldier.', e)));
}
mirrorBox.addEventListener('change', () => (applySettings(), retargeter?.reset()));
travelBox.addEventListener('change', applySettings);
pitchInput.addEventListener('input', applySettings);
analyseButton.addEventListener('click', () => void analyseVideo());
playButton.addEventListener('click', () => {
  // After setting the end, playing means playing the part.
  const at = isSolo() ? solo.time : video.currentTime;
  if (!isPlaying() && at > trim.end - 0.05 && at < trim.end + 0.05) {
    if (isSolo()) solo.time = trim.start;
    else video.currentTime = trim.start;
  }
  if (isSolo()) {
    solo.playing = !solo.playing;
    updateControls();
  } else void (video.paused ? video.play().catch(() => undefined) : video.pause());
});
$('trim-start').addEventListener('click', () => {
  const start = video.currentTime;
  setTrim({ start, end: trim.end > start + 0.2 ? trim.end : Infinity });
});
$('trim-end').addEventListener('click', () => {
  const end = video.currentTime;
  if (end < 0.2) return;
  setTrim({ start: trim.start < end - 0.2 ? trim.start : 0, end });
  video.currentTime = trim.start; // show the chosen part from its beginning
});
$('trim-reset').addEventListener('click', () => {
  setTrim({ start: 0, end: Infinity });
  if (motion) alignMotion(); // all of the motion
});
video.addEventListener('play', () => (playButton.textContent = 'Pause'));
video.addEventListener('pause', () => (playButton.textContent = 'Play'));
function toggleHelp(): void {
  const help = $('help');
  help.hidden = !help.hidden;
  $('help-toggle').setAttribute('aria-expanded', String(!help.hidden));
}
$('help-toggle').addEventListener('click', toggleHelp);

// Playback keys work everywhere except where a key already means something.
document.addEventListener('keydown', (e) => {
  const at = e.target as Element;
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || $('timebar').hidden) return;
  if (at.closest('input, select, textarea, dialog') || (e.key === ' ' && at.closest('button, summary'))) return;
  if (e.key === ' ') {
    if (!e.repeat) playButton.click();
  } else if (e.key === 'Backspace') {
    if (!e.repeat) toggleHelp();
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    const speed = $<HTMLSelectElement>('speed');
    const next = speed.selectedIndex + (e.key === 'ArrowUp' ? 1 : -1);
    if (next >= 0 && next < speed.options.length) {
      speed.selectedIndex = next;
      speed.dispatchEvent(new Event('change', { bubbles: true }));
    }
  } else return timeline.key(e);
  e.preventDefault();
});
// A control that was clicked with the mouse would otherwise keep Space and the arrows for itself.
document.addEventListener('click', (e) => {
  const used = (e.target as Element).closest<HTMLElement>('button, input[type=checkbox], input[type=radio], input[type=range]');
  if (e.detail > 0 && used && !used.closest('dialog')) used.blur();
});

$('zoom-part').addEventListener('click', () => timeline.show(trim.start, Math.min(trim.end, playLength())));
$('zoom-all').addEventListener('click', () => timeline.showAll());
$('back').addEventListener('click', () => {
  const steps = stepsFor(mode());
  goTo(steps[Math.max(0, steps.findIndex((s) => s.id === step) - 1)]!.id);
});
$('next').addEventListener('click', () => {
  const steps = stepsFor(mode());
  goTo(steps[Math.min(steps.length - 1, steps.findIndex((s) => s.id === step) + 1)]!.id);
});
$('restart').addEventListener('click', () => {
  if (source === 'camera' && take && !confirm('Your recording is lost if you have not saved it. Start over?')) return;
  motion = null;
  closeSource();
  resetMotion();
  trim = { start: 0, end: Infinity };
  if (view !== 'soldier') setView('soldier');
  updateControls();
});
$('motion-video').addEventListener('click', () => $('video-input').click());

for (const radio of document.querySelectorAll<HTMLInputElement>('input[name=backend]')) {
  radio.addEventListener('change', async () => {
    const id = radio.value as BackendId;
    if (id === 'instanthmr' && !(await instantHmrReady())) {
      document.querySelector<HTMLInputElement>('input[value=mediapipe]')!.checked = true;
      return;
    }
    backendId = id;
    await startDetection();
  });
}

async function instantHmrReady(): Promise<boolean> {
  if (!(await isWebGpuAvailable())) {
    status('Quality mode needs WebGPU, which this browser has not enabled.', { error: true, forMs: 8000 });
    return false;
  }
  if (localStorage.getItem('instanthmr-accepted')) return true;
  const ok = await ask(
    'Download the quality model?',
    '176 MB, kept in this browser so it is only downloaded once. It is slower than Fast mode; on a video, "Analyse first, then play" gives the smoothest result. The model is licensed for non-commercial use only.',
  );
  if (ok) localStorage.setItem('instanthmr-accepted', '1');
  return ok;
}

document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files[0];
  if (!file) return;
  if (/\.(pk3|zip)$/i.test(file.name)) void useFiles(() => openPk3File(file));
  else if (/\.bvh$/i.test(file.name)) void openMotion(file);
  else if (files) void openVideo(file);
});

// ---------- saving ----------

function videoName(): string {
  return videoFile instanceof File ? videoFile.name.replace(/\.[^.]+$/, '') : 'dance';
}

function toggleRecording(): void {
  if (!recording) {
    take = null;
    recording = [];
  } else {
    const first = recording[0];
    const last = recording.at(-1);
    if (first && last && last.timeMs - first.timeMs > 300) {
      take = { name: 'dance', track: cleanUp(recording), startMs: first.timeMs, durationMs: last.timeMs - first.timeMs, source: null };
      recorded = take;
      trim = { start: 0, end: Infinity };
      Object.assign(solo, { time: 0, playing: true });
      timeline.showNext();
    } else status('Nobody was in view during the recording.', { error: true, forMs: 5000 });
    recording = null;
  }
  updateControls();
}

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function save(kind: 'video' | 'bvh'): Promise<void> {
  if (!take && !motion && source === 'video') await analyseVideo(false);
  if (!skeleton || exporting || (motion && kind === 'bvh')) return;
  const current = take;
  if (!current && !motion) return;
  const settings: TakeSettings = {
    mirror: mirrorBox.checked, rootMotion: travelBox.checked, cameraPitch: (Number(pitchInput.value) * Math.PI) / 180,
  };
  const start = isSolo() ? 0 : motion?.start || 0;
  const act = motion
    ? motionPerformance(motion.data, start, trim.start, trim.end, source === 'video' ? videoFile : null)
    : takePerformance(current!, skeleton, settings);
  if (!act) {
    status('The chosen part of the video has no motion.', { error: true });
    return;
  }
  const name = `${motion ? motion.name.replace(/(@[\d.]+s)?\.bvh$/i, '') : current!.name}-${teamSelect.value}-${classSelect.value}`;
  let cancelled = false;
  const cancel = $<HTMLButtonElement>('cancel');
  cancel.onclick = () => (cancelled = true);
  exporting = true;
  solo.playing = false;
  finalKey = ''; // the stage is set up anew afterwards
  scene.setVideoView(null);
  updateControls();
  video.pause();
  let clip: ClipReader | null = null;
  try {
    if (kind === 'bvh' && current) {
      const file = current.source;
      const linked = $<HTMLInputElement>('save-sync').checked && file instanceof File && source === 'video';
      const sync = linked
        ? {
            info: { video: { name: file.name, bytes: file.size, seconds: video.duration }, start: current.startMs / 1000, mirror: settings.mirror },
            fit: filmedPosition,
          }
        : null;
      download(new Blob([takeToBvh(current, skeleton, settings, 30, sync)], { type: 'text/plain' }), `${current.name}@${(current.startMs / 1000).toFixed(1)}s.bvh`);
      status('Saved the motion.', { forMs: 4000 });
      return;
    }
    cancel.hidden = false;
    const transparent = $<HTMLInputElement>('save-transparent').checked;
    const side = sideBySide();
    if (side) clip = (act.source && (await openClip(act.source))) ?? seekingReader();
    const result = await renderTake(scene, $<HTMLCanvasElement>('stage'), act, {
      original: clip && { clip, width: video.videoWidth, height: video.videoHeight, mirrored: settings.mirror },
      caption: $<HTMLInputElement>('save-caption').value,
      transparent,
      onProgress: (f) => status(`Making the video: ${Math.round(f * 100)}%`, { progress: f }),
      cancelled: () => cancelled,
    });
    if (result) download(result.blob, `${name}${side ? '-compared' : ''}${transparent ? '-transparent' : ''}.${result.extension}`);
    status(result ? `Saved the video${result.soundKept ? '' : ', without sound: this browser cannot encode it'}.` : 'Cancelled.', { forMs: 5000 });
  } catch (e) {
    fail('Could not save.', e);
  } finally {
    clip?.close();
    cancel.hidden = true;
    exporting = false;
    updateControls();
  }
}

$('record').addEventListener('click', toggleRecording);
$('save-video').addEventListener('click', () => void save('video'));
$('save-bvh').addEventListener('click', () => void save('bvh'));

// ---------- drawing ----------

let shown: PoseFrame | null = null;
function currentFrame(now: number): PoseFrame | null {
  if (trackIsAnalysis) return track.sample(video.currentTime * 1000);
  // Analysis fills the track in media time: the clock-based clean-up below must not touch it.
  if (analysing) return track.last();
  const at = now - liveDelay;
  track.dropBefore(at - 1000);
  return track.sample(at, 500);
}

const LOST = 'Nobody in view. Step back until your whole body is visible.';
let wasLost = false;
let lastPosition = 0;
function tick(now: number): void {
  requestAnimationFrame(tick);
  if (exporting) return; // the exporter owns the stage
  const passed = Math.min(0.25, (now - solo.last) / 1000); // little after a pause of the whole page
  solo.last = now;
  if (isSolo() && solo.playing) {
    solo.time = advance(solo.time, passed * Number($<HTMLSelectElement>('speed').value), trim, playLength());
  }
  preparePreview();
  updateTimeline(now);
  // Loop within the chosen part, but let people seek past its end to choose a later one.
  if (source === 'video' && !analysing && !video.paused && lastPosition < trim.end && video.currentTime >= trim.end && video.currentTime < trim.end + 0.5) {
    video.currentTime = trim.start;
  }
  lastPosition = video.currentTime;
  updateVideoView();
  if (skeleton && retargeter) {
    if (motion) {
      const clock = source === 'video' ? video.currentTime - (motion.start || 0) : Math.min(solo.time, motion.data.durationSeconds - 0.001);
      const at = motion.data.sample(clock);
      if (at && onVideo()) lastFit = at.filmed ?? lastFit;
      if (at) scene.setPose(at.pose, onVideo() ? lastFit : at.offset);
      drawOverlay(null);
    } else if (source === 'none') {
      const frame = IDLE.first + (Math.floor((now / 1000) * IDLE.fps) % IDLE.length);
      scene.setPose(skeleton.sampleFrame(frame));
    } else {
      const next = isReview() ? recorded!.track.sample(recorded!.startMs + solo.time * 1000, 500) : currentFrame(now);
      if (next && next.timeMs !== shown?.timeMs) {
        if (shown && next.timeMs < shown.timeMs) retargeter.reset();
        const { pose, offset } = retargeter.apply(mirrorBox.checked ? mirrorFrame(next) : next);
        if (onVideo()) lastFit = filmedPosition(pose, mirrorBox.checked ? mirrorFrame(next) : next) ?? lastFit;
        scene.setPose(pose, onVideo() ? lastFit : offset);
      }
      if (next) shown = next;
      drawOverlay(next ?? (video.paused ? shown : null));
      const lost = !!backend && !previewing() && !analysing && !trackIsAnalysis && !video.paused && performance.now() - lastSeen > 2000;
      if (lost && !wasLost && $('status').hidden) status(LOST);
      else if (!lost && $('status-text').textContent === LOST) status('');
      wasLost = lost;
    }
  }
  scene.render();
  if (finalPage) {
    if (video.readyState >= 2) finalPage.drawOriginal(video, mirrorBox.checked);
    finalPage.drawSoldier($<HTMLCanvasElement>('stage'));
  }
}

function drawOverlay(frame: PoseFrame | null): void {
  const box = overlay.getBoundingClientRect();
  const scale = Math.min(box.width / (video.videoWidth || 1), box.height / (video.videoHeight || 1)) * devicePixelRatio;
  const width = Math.round(video.videoWidth * scale);
  const height = Math.round(video.videoHeight * scale);
  if (!width || !height) return;
  if (overlay.width !== width || overlay.height !== height) {
    overlay.width = width;
    overlay.height = height;
  }
  const ctx = overlay.getContext('2d')!;
  ctx.clearRect(0, 0, width, height);
  if (analysisPicture) ctx.drawImage(analysisPicture, 0, 0, width, height);
  if (highlight) {
    ctx.globalAlpha = 0.55;
    ctx.drawImage(highlight, 0, 0, width, height);
    ctx.globalAlpha = 1;
  }
  if (frame && !choosing && $<HTMLInputElement>('skeleton').checked) drawPoseOverlay(ctx, frame, width, height);
}

new ResizeObserver(layout).observe($('panel'));
addEventListener('resize', () => (layout(), scene.resize()));
updateControls();
applySettings();
requestAnimationFrame(tick);

async function autoLoad(): Promise<void> {
  // ?setup shows the first screen even when models could be loaded without asking.
  if (new URLSearchParams(location.search).has('setup')) return;
  if (import.meta.env.DEV && (await fetch(LOCAL_URL, { method: 'HEAD' })).ok) {
    return useFiles(() => openPk3Url(LOCAL_URL, progress));
  }
  if (localStorage.getItem(EULA_KEY)) return downloadModels(); // comes from the browser's cache after the first time
}
void autoLoad();
