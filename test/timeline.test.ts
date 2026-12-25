import { expect, it } from 'vitest';
import { advance, clampView, clock, fillGaps, leavesView, tickStep, toSpans, wheelPixels } from '../src/ui/timeline';

it('joins samples and marks what is missing', () => {
  const step = 1 / 30;
  const samples = Array.from({ length: 90 }, (_, i) => ({ time: 10 + (i + 0.5) * step, level: i < 60 ? ('good' as const) : ('unsure' as const) })).filter((_, i) => i < 30 || i >= 45);
  const spans = fillGaps(toSpans(samples, step), { from: 10, to: 14 }, 'missing');
  expect(spans.map((s) => [s.from.toFixed(2), s.to.toFixed(2), s.level])).toEqual([
    ['10.00', '11.00', 'good'], ['11.00', '11.50', 'missing'], ['11.50', '12.00', 'good'], ['12.00', '13.00', 'unsure'], ['13.00', '14.00', 'missing'],
  ]);
});

it('keeps the view inside the video', () => {
  expect(clampView({ from: -5, to: 5 }, 100)).toEqual({ from: 0, to: 10 });
  expect(clampView({ from: 95, to: 105 }, 100)).toEqual({ from: 90, to: 100 });
  expect(clampView({ from: -50, to: 500 }, 100)).toEqual({ from: 0, to: 100 });
});

it('labels times sensibly', () => {
  expect([clock(270.9), clock(59.96), clock(65, 0), clock(3.456, 2)]).toEqual(['4:30.9', '1:00.0', '1:05', '0:03.46']);
  expect([tickStep(325 / 1400), tickStep(10 / 1400), tickStep(0.5 / 1400)]).toEqual([30, 0.5, 0.1]);
});

it('marks a single dropped picture as missing', () => {
  const step = 1 / 30;
  const samples = Array.from({ length: 30 }, (_, i) => ({ time: (i + 0.5) * step, level: 'good' as const })).filter((_, i) => i !== 10);
  expect(fillGaps(toSpans(samples, step), { from: 0, to: 1 }, 'missing').map((s) => s.level)).toEqual(['good', 'missing', 'good']);
});

it('follows playback only when it leaves the view by itself', () => {
  expect(leavesView(9.99, 10.01, { from: 0, to: 10 })).toBe(true);
  expect(leavesView(9.9, 2, { from: 5, to: 10 })).toBe(true); // jumps back at the end of the part
  expect(leavesView(3, 3.02, { from: 270, to: 290 })).toBe(false); // zoomed in elsewhere
});

it('treats touchpads and mice alike', () => {
  expect([wheelPixels(4, 0), wheelPixels(3, 1), wheelPixels(-900, 0)]).toEqual([4, 99, -150]);
});

it('loops a motion within its part', () => {
  const part = { start: 2, end: 5 };
  expect(advance(3, 0.5, part, 10)).toBe(3.5);
  expect(advance(4.9, 0.2, part, 10)).toBe(2);
  expect(advance(7, 0.5, part, 10)).toBe(7.5); // somebody looks behind the part
  expect(advance(9.9, 0.2, part, 10)).toBe(2);
  expect(advance(9.9, 0.2, { start: 0, end: Infinity }, 10)).toBe(0);
});
