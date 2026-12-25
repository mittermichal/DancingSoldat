import { describe, expect, it } from 'vitest';
import { faceFrames, FACES, HIGHEST_RANK, RANK_NAMES, type Face } from '../src/render/look';

describe('faceFrames', () => {
  it('stays inside its piece and never jumps when swinging', () => {
    for (const face of Object.keys(FACES) as Face[]) {
      const { first, length } = FACES[face];
      for (let t = 0; t < 20; t += 0.013) {
        const { from, to, blend } = faceFrames(face, t, 401);
        for (const f of [from, to]) expect(f >= first && f < first + length, `${face} ${t}`).toBe(true);
        expect(blend >= 0 && blend < 1).toBe(true);
        if ('swing' in FACES[face]) expect(Math.abs(from - to)).toBe(1);
      }
    }
  });
  it('falls back to the first frame of a shorter head', () => {
    expect(faceFrames('smile', 1, 100)).toEqual({ from: 0, to: 0, blend: 0 });
  });
});

it('names every rank for both teams', () => {
  expect(RANK_NAMES.axis).toHaveLength(HIGHEST_RANK);
  expect(RANK_NAMES.allied).toHaveLength(HIGHEST_RANK);
});
