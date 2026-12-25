import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { isShown, stepsFor, type Mode } from '../src/ui/steps';

const places = [...readFileSync('index.html', 'utf8').matchAll(/data-in="([^"]+)"/g)].map((m) => m[1]!);
const modes: Mode[] = ['camera', 'video', 'motion'];

it('has controls for every step, and only for steps that exist', () => {
  for (const mode of modes) {
    for (const { id } of stepsFor(mode)) expect(places.some((p) => p.split(' ').includes(`${mode}:${id}`)), `${mode}:${id}`).toBe(true);
  }
  const known = new Set(['start', ...modes, ...modes.flatMap((m) => stepsFor(m).map((s) => `${m}:${s.id}`))]);
  for (const p of places.flatMap((q) => q.split(' '))) expect(known.has(p), p).toBe(true);
});

it('shows what belongs to a step', () => {
  expect(isShown('video:part camera', 'video', 'part')).toBe(true);
  expect(isShown('video:part camera', 'video', 'save')).toBe(false);
  expect(isShown('video:part camera', 'camera', 'save')).toBe(true);
});
