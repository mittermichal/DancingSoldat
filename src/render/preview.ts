/**
 * Development page: plays stock clips on any character.
 * URL parameters: who=axis/soldier, clip=relaxed_idle_no, frame=0 (stops there), yaw=90 (degrees around), pak=<url>.
 */
import { openPk3Url } from '../assets/pk3';
import { loadAnimGroup } from '../format';
import type { Skeleton } from '../types';
import { SoldierScene, type SoldierClass, type Team } from './scene';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
const who = $<HTMLSelectElement>('who');
const clipSelect = $<HTMLSelectElement>('clip');
const play = $<HTMLInputElement>('play');
const info = $('info');

for (const team of ['axis', 'allied']) {
  for (const cls of ['soldier', 'medic', 'engineer', 'fieldops', 'cvops']) who.add(new Option(`${team}/${cls}`));
}
who.value = params.get('who') ?? 'axis/soldier';

const view = new SoldierScene($<HTMLCanvasElement>('view'));
Object.assign(window, { view });

const files = await openPk3Url(params.get('pak') ?? '/local/pak0.pk3', (n, total, label) => (info.textContent = `${label} ${n}/${total}`));
let skeleton: Skeleton | null = null;
const load = async (): Promise<void> => {
  const [team, cls] = who.value.split('/') as [Team, SoldierClass];
  skeleton = await view.loadCharacter(files, team, cls, (n, total, label) => (info.textContent = `${label} ${n}/${total}`));
  info.textContent = 'ready';
};
await load();
who.addEventListener('change', () => void load());

const clips = await loadAnimGroup(files);
for (const c of clips) clipSelect.add(new Option(c.name));
clipSelect.value = params.get('clip') ?? 'relaxed_idle_no';

const yaw = (Number(params.get('yaw') ?? 0) * Math.PI) / 180;
if (yaw) {
  const { camera } = view as unknown as { camera: { position: { x: number; z: number } } };
  const distance = camera.position.z;
  camera.position.x = Math.sin(yaw) * distance;
  camera.position.z = Math.cos(yaw) * distance;
}
const fixed = params.get('frame');
if (fixed !== null) play.checked = false;
let time = fixed === null ? 0 : Number(fixed) / clips.find((c) => c.name === clipSelect.value)!.fps + 1e-4;
let last = performance.now();
const tick = (now: number): void => {
  if (play.checked) time += Math.max(0, now - last) / 1000;
  last = now;
  const clip = clips.find((c) => c.name === clipSelect.value);
  if (clip && skeleton) {
    const frame = Math.floor(time * clip.fps) % clip.length;
    view.setPose(skeleton.sampleFrame(clip.firstFrame + (clip.reversed ? clip.length - 1 - frame : frame)));
  }
  view.render();
  requestAnimationFrame(tick);
};
requestAnimationFrame(tick);
