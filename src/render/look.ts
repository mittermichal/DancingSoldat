/** What can be changed about a soldier besides team and class, all from the stock pak. */
import type { Team } from './character';

export interface Look {
  helmet: boolean;
  backpack: boolean;
  /** The body the game shows after a covert ops took the uniform. */
  stolenUniform: boolean;
  /** 1 to HIGHEST_RANK; 1 has no badge. */
  rank: number;
  /** 0 (none) to 4. */
  blood: number;
  face: Face;
}

/** From bg_misc.c. */
export const RANK_NAMES: Record<Team, string[]> = {
  axis: ['Schutze', 'Oberschutze', 'Gefreiter', 'Feldwebel', 'Leutnant', 'Hauptmann', 'Major', 'Oberst', 'Generalmajor', 'Generalleutnant', 'General'],
  allied: ['Private', 'Private 1st Class', 'Corporal', 'Sergeant', 'Lieutenant', 'Captain', 'Major', 'Colonel', 'Brigadier General', 'Lieutenant General', 'General'],
};
export const HIGHEST_RANK = 11;

interface FaceClip {
  name: string;
  first: number;
  length: number;
  fps: number;
  /** Plays forwards and backwards, for pieces whose end does not fit their start. */
  swing?: boolean;
}

/** Pieces of head.md3, from animations/human/heads/base.anim. */
export const FACES = {
  normal: { name: 'Normal', first: 148, length: 40, fps: 8 }, // HD_IDLE1, what the game plays on living players
  look: { name: 'Looking around', first: 5, length: 46, fps: 10 }, // HD_IDLE4
  smile: { name: 'Smile', first: 369, length: 8, fps: 6, swing: true }, // SMILE without its start and end
  attack: { name: 'Angry', first: 56, length: 4, fps: 6, swing: true }, // end of HD_ATTACK
  pain: { name: 'In pain', first: 203, length: 50, fps: 10 }, // HD_DAMAGED_IDLE1
  dying: { name: 'Dying', first: 253, length: 75, fps: 10 }, // HD_DAMAGED_IDLE2
} satisfies Record<string, FaceClip>;
export type Face = keyof typeof FACES;

export const DEFAULT_LOOK: Look = { helmet: true, backpack: true, stolenUniform: false, rank: 1, blood: 0, face: 'normal' };

/** The two frames to mix at a time, and how much of the second. */
export function faceFrames(face: Face, seconds: number, numFrames: number): { from: number; to: number; blend: number } {
  const { first, length, fps, swing }: FaceClip = FACES[face];
  if (first + length > numFrames) return { from: 0, to: 0, blend: 0 }; // another head model
  const steps = swing ? 2 * (length - 1) : length;
  const t = (seconds * fps) % steps;
  const frame = (step: number): number => first + (swing && step >= length ? steps - step : step);
  const step = Math.floor(t);
  return { from: frame(step), to: frame((step + 1) % steps), blend: t - step };
}
