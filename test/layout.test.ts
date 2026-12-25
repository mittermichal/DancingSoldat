import { expect, it } from 'vitest';
import { captionLines, planLayout } from '../src/export/layout';

it('keeps both pictures the same height, undistorted and inside 1920 x 1080', () => {
  for (const aspect of [16 / 9, 4 / 3, 1, 9 / 16, 2.39]) {
    for (const caption of [false, true]) {
      const l = planLayout(aspect, caption);
      expect(l.width).toBeLessThanOrEqual(1920);
      expect(l.height).toBeLessThanOrEqual(1080);
      expect([l.width % 2, l.height % 2]).toEqual([0, 0]);
      expect(l.original!.height).toBe(l.soldier.height);
      expect(l.original!.width / l.original!.height).toBeCloseTo(aspect, 1);
      expect(l.soldier.x + l.soldier.width).toBe(l.width);
      expect(l.soldier.y + l.soldier.height).toBe(l.height);
    }
  }
  expect(planLayout(null, true)).toMatchObject({ width: 1920, height: 1080, original: null });
});

it('breaks long captions into two even lines', () => {
  expect(captionLines('  Short  one ', () => true)).toEqual(['Short one']);
  expect(captionLines('Raygun at the Olympics in Paris 2024', () => false)).toEqual(['Raygun at the Olympics', 'in Paris 2024']);
});
