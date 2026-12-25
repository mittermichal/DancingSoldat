import { expect, it } from 'vitest';
import { frameTimes } from '../src/pose/clip-reader';

it('steps through exactly the chosen part', () => {
  const t = frameTimes(30, 270.9, 281);
  expect(t.length).toBe(303);
  expect(t[0]).toBeGreaterThan(270.9);
  expect(t.at(-1)).toBeLessThan(281);
  expect(frameTimes(30, 5, 4)).toEqual([]);
});
