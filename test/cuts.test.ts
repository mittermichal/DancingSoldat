import { expect, it } from 'vitest';
import { isCut } from '../src/pose/cuts';

it('tells cuts from fast pans', () => {
  const cutsIn = (c: number[]): number[] => c.flatMap((_, i) => (isCut(c, i) ? [i] : []));
  expect(cutsIn([5, 6, 8, 59, 7, 6, 5])).toEqual([3]);
  expect(cutsIn([6, 8, 25, 33, 38, 36, 31, 27, 35, 9, 7])).toEqual([]);
  expect(cutsIn([28, 30, 33, 54, 31, 12])).toEqual([3]); // during a pan
  expect(cutsIn([3, 4, 12, 4, 3])).toEqual([]); // a sudden move
});
