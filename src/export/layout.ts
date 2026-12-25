export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Layout {
  width: number;
  height: number;
  /** Strip above the picture; null without a caption. */
  caption: Box | null;
  /** Original video; null when only the soldier is shown. */
  original: Box | null;
  soldier: Box;
}

const even = (v: number): number => Math.floor(v / 2) * 2;
/** Width of the soldier's half compared to its height. */
const SOLDIER_ASPECT = 1.15;

/** `aspect` is the original video's width / height, or null to show only the soldier. Sizes are even, as encoders demand. */
export function planLayout(aspect: number | null, caption: boolean): Layout {
  const strip = caption ? 110 : 0;
  if (aspect === null) {
    // stays 1920 x 1080, which every site accepts
    return { width: 1920, height: 1080, caption: caption ? { x: 0, y: 0, width: 1920, height: strip } : null, original: null, soldier: { x: 0, y: strip, width: 1920, height: 1080 - strip } };
  }
  // Both get the same height; the video is as large as fits into 1920 x 1080.
  const height = even(Math.min(1080 - strip, 1920 / (aspect + SOLDIER_ASPECT)));
  const left = even(height * aspect);
  const right = even(height * SOLDIER_ASPECT);
  return {
    width: left + right,
    height: height + strip,
    caption: caption ? { x: 0, y: 0, width: left + right, height: strip } : null,
    original: { x: 0, y: strip, width: left, height },
    soldier: { x: left, y: strip, width: right, height },
  };
}

/** Splits a caption into at most two lines of similar length. */
export function captionLines(text: string, fits: (line: string) => boolean): string[] {
  const words = text.trim().split(/\s+/);
  if (words.length < 2 || fits(words.join(' '))) return [words.join(' ')];
  let best = [words.join(' ')];
  let longest = Infinity;
  for (let i = 1; i < words.length; i++) {
    const lines = [words.slice(0, i).join(' '), words.slice(i).join(' ')];
    const worst = Math.max(...lines.map((l) => l.length));
    if (worst <= longest) [best, longest] = [lines, worst];
  }
  return best;
}
