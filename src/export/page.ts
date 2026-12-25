import { captionLines, planLayout, type Box, type Layout } from './layout';

const BACKGROUND = '#17191a';

function drawCaption(ctx: CanvasRenderingContext2D, text: string, box: Box): void {
  const font = (px: number): string => `600 ${px}px system-ui, sans-serif`;
  const room = box.width * 0.94;
  ctx.font = font(56);
  const lines = captionLines(text, (l) => ctx.measureText(l).width <= room);
  let size = lines.length > 1 ? 42 : 56;
  ctx.font = font(size);
  size *= Math.min(1, room / Math.max(...lines.map((l) => ctx.measureText(l).width)));
  ctx.font = font(size);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = size / 6;
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)'; // readable on any background, also when that is transparent
  ctx.fillStyle = '#fff';
  lines.forEach((line, i) => {
    const y = box.y + box.height / 2 + (i - (lines.length - 1) / 2) * size * 1.12;
    ctx.strokeText(line, box.x + box.width / 2, y);
    ctx.fillText(line, box.x + box.width / 2, y);
  });
}

export interface PageOptions {
  /** Width / height of the original video; null to show only the soldier. */
  aspect: number | null;
  caption: string;
  transparent: boolean;
}

/** One picture of the finished video. The preview draws the same page, only smaller. */
export class Page {
  readonly layout: Layout;
  private readonly ctx: CanvasRenderingContext2D;

  constructor(readonly canvas: HTMLCanvasElement, options: PageOptions, scale = 1) {
    const caption = options.caption.trim();
    this.layout = planLayout(options.aspect, caption !== '');
    canvas.width = Math.round(this.layout.width * scale);
    canvas.height = Math.round(this.layout.height * scale); // this also clears it
    this.ctx = canvas.getContext('2d')!;
    this.ctx.scale(scale, scale);
    // Everything that stays the same is drawn once; frames only repaint their own boxes.
    if (!options.transparent) {
      this.ctx.fillStyle = BACKGROUND;
      this.ctx.fillRect(0, 0, this.layout.width, this.layout.height);
    }
    if (this.layout.caption) drawCaption(this.ctx, caption, this.layout.caption);
  }

  drawOriginal(picture: CanvasImageSource, mirrored: boolean): void {
    const b = this.layout.original;
    if (!b) return;
    this.ctx.save();
    if (mirrored) this.ctx.transform(-1, 0, 0, 1, 2 * b.x + b.width, 0);
    this.ctx.drawImage(picture, b.x, b.y, b.width, b.height);
    this.ctx.restore();
  }

  drawSoldier(picture: CanvasImageSource): void {
    const b = this.layout.soldier;
    this.ctx.clearRect(b.x, b.y, b.width, b.height);
    this.ctx.drawImage(picture, b.x, b.y, b.width, b.height);
  }
}
