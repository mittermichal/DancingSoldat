const WIDTH = 32;
const HEIGHT = 18;

/** Mean change per colour value, 0..255. */
export function difference(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) if (i % 4 !== 3) sum += Math.abs(a[i]! - b[i]!);
  return sum / (a.length * 0.75);
}

/**
 * A cut is one big change with calmer ones around it; a fast pan changes the picture as much, but again and again. On
 * Olympic footage real cuts were at least 1.6 times their surroundings, everything else at most 1.25. Slow dissolves are
 * not found.
 */
export function isCut(changes: number[], i: number): boolean {
  const around = [i - 2, i - 1, i + 1, i + 2].map((k) => changes[k] ?? 0);
  return changes[i]! > 22 && changes[i]! > 1.45 * Math.max(6, ...around);
}

/** Finds camera cuts from tiny versions of the pictures; give it about ten per second. */
export class CutFinder {
  readonly cuts: number[] = [];
  private readonly canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  private last: { seconds: number; pixels: Uint8ClampedArray } | null = null;
  private readonly changes: number[] = [];
  private readonly times: number[] = [];

  add(picture: CanvasImageSource, seconds: number): void {
    const ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(picture, 0, 0, WIDTH, HEIGHT);
    const { data } = ctx.getImageData(0, 0, WIDTH, HEIGHT);
    if (this.last) {
      this.changes.push(difference(this.last.pixels, data));
      this.times.push((this.last.seconds + seconds) / 2);
      this.check(this.changes.length - 3);
    }
    this.last = { seconds, pixels: data };
  }

  /** Looks at the last pictures, which have nothing after them. */
  finish(): void {
    for (const back of [2, 1]) this.check(this.changes.length - back);
  }

  private check(i: number): void {
    if (i >= 0 && isCut(this.changes, i)) this.cuts.push(this.times[i]!);
  }
}
