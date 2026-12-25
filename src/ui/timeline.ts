export type Level = 'good' | 'unsure' | 'missing';

export interface Span {
  from: number;
  to: number;
  level: Level;
}

export interface Row {
  label: string;
  spans: Span[];
  /** Said about places without a span. */
  empty: string;
  names: Record<Level, string>;
}

export interface TimelineState {
  duration: number;
  time: number;
  /** The part that is used, seconds. */
  trim: { start: number; end: number };
  rows: Row[];
  /** Moments at which the dancer was clicked. */
  clicks: number[];
  /** Camera cuts. */
  cuts: number[];
  locked: boolean;
}

export interface View {
  from: number;
  to: number;
}

const GUTTER = 84;
const RULER = 22;
const BAND = 20;
const ROW = 18;
const GRAB = 9;
const MIN_VIEW = 0.5;

/** Joins neighbouring samples of the same level. `step` is the time each sample stands for, seconds. */
export function toSpans(samples: { time: number; level: Level }[], step: number): Span[] {
  const spans: Span[] = [];
  for (const { time, level } of samples) {
    const last = spans.at(-1);
    if (last && last.level === level && time - step / 2 <= last.to + step * 0.6) last.to = time + step / 2;
    else spans.push({ from: Math.max(time - step / 2, last ? last.to : 0), to: time + step / 2, level });
  }
  return spans;
}

/** Fills everything in a range that has no span. */
export function fillGaps(spans: Span[], range: View, level: Level): Span[] {
  const out: Span[] = [];
  let at = range.from;
  for (const s of spans) {
    if (s.from > at + 0.01) out.push({ from: at, to: s.from, level });
    out.push(s);
    at = Math.max(at, s.to);
  }
  if (range.to > at + 0.01) out.push({ from: at, to: range.to, level });
  return out;
}

export function clampView(view: View, duration: number): View {
  const size = Math.min(duration, Math.max(MIN_VIEW, view.to - view.from));
  const from = Math.min(duration - size, Math.max(0, view.from));
  return { from, to: from + size };
}

/** Where playback is after `by` seconds. Loops within the part, but goes on when started behind it, like the video. */
export function advance(time: number, by: number, part: { start: number; end: number }, duration: number): number {
  const next = time + by;
  const end = time < part.end ? Math.min(part.end, duration) : duration;
  return next >= end ? part.start : next;
}

/** How much a wheel event moves, pixels: mice send few big steps, touchpads many small ones. */
export function wheelPixels(delta: number, mode: number): number {
  return Math.min(150, Math.max(-150, delta * (mode === 1 ? 33 : mode === 2 ? 400 : 1)));
}

/** Playback only takes the view along when it leaves it by itself, not when somebody looks elsewhere. */
export const leavesView = (before: number, now: number, view: View): boolean =>
  before >= view.from && before <= view.to && (now > view.to || now < view.from);

/** Distance between time marks so that they are at least `room` pixels apart. */
export function tickStep(secondsPerPixel: number, room = 70): number {
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
  return steps.find((s) => s / secondsPerPixel >= room) ?? 7200;
}

export function clock(seconds: number, digits = 1): string {
  if (!Number.isFinite(seconds)) return 'the end';
  const unit = 10 ** digits;
  const whole = Math.round(seconds * unit);
  return `${Math.floor(whole / (60 * unit))}:${((whole % (60 * unit)) / unit).toFixed(digits).padStart(digits ? 3 + digits : 2, '0')}`;
}

type Drag = 'seek' | 'start' | 'end' | 'pan';

/** The video's time line: position, chosen part and what was found when. */
export class Timeline {
  private view: View = { from: 0, to: 1 };
  private state: TimelineState | null = null;
  private drag: Drag | null = null;
  private dragged: { start: number; end: number } | null = null;
  private hover: { x: number; y: number } | null = null;
  private drawn = '';
  private panFrom = 0;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly note: HTMLElement,
    private readonly on: { seek(seconds: number): void; trim(part: { start: number; end: number }): void },
  ) {
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', () => this.up());
    canvas.addEventListener('pointercancel', () => {
      this.drag = this.dragged = null;
    });
    canvas.addEventListener('pointerleave', () => (this.hover = null));
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    canvas.addEventListener('keydown', (e) => this.key(e));
  }

  /** Shows a part with some room around it. */
  show(from: number, to: number): void {
    if (!this.state) return;
    const room = (to - from) * 0.08;
    this.view = clampView({ from: from - room, to: to + room }, this.state.duration);
  }

  showAll(): void {
    this.view = { from: 0, to: this.state?.duration ?? 1 };
  }

  /** Another video follows: start with all of it in view. */
  showNext(): void {
    this.state = null;
  }

  /** Call for every screen refresh; draws only when something changed. */
  update(state: TimelineState, version: number, playing: boolean): void {
    const isNew = this.state?.duration !== state.duration;
    const before = this.state?.time ?? state.time;
    this.state = state;
    if (isNew) this.showAll();
    const size = this.view.to - this.view.from;
    if (playing && !this.drag && leavesView(before, state.time, this.view)) {
      this.view = clampView({ from: state.time - size * 0.05, to: state.time + size * 0.95 }, state.duration);
    }
    const { width, height } = this.canvas.getBoundingClientRect();
    const key = [width, height, devicePixelRatio, version, state.time.toFixed(3), state.trim.start, state.trim.end, state.locked, state.rows.length, state.clicks.length,
      state.cuts.length, this.view.from, this.view.to, this.hover?.x, this.hover?.y, this.dragged?.start, this.dragged?.end].join();
    if (key === this.drawn || !width) return;
    this.drawn = key;
    this.draw(width, height);
  }

  /** Call after the colours or fonts of the page changed. */
  restyle(): void {
    this.drawn = '';
  }

  static height(rows: number): number {
    return RULER + BAND + rows * ROW + 6;
  }

  private get part(): { start: number; end: number } {
    const { trim, duration } = this.state!;
    return this.dragged ?? { start: trim.start, end: Math.min(trim.end, duration) };
  }

  private x(seconds: number): number {
    const w = this.canvas.clientWidth - GUTTER - 8;
    return GUTTER + ((seconds - this.view.from) / (this.view.to - this.view.from)) * w;
  }

  private seconds(x: number): number {
    const w = this.canvas.clientWidth - GUTTER - 8;
    const t = this.view.from + ((x - GUTTER) / w) * (this.view.to - this.view.from);
    return Math.min(this.state!.duration, Math.max(0, t));
  }

  private handleAt(x: number, y: number): 'start' | 'end' | null {
    if (y < RULER || y > RULER + BAND || this.state!.locked) return null;
    const a = Math.abs(x - this.x(this.part.start));
    const b = Math.abs(x - this.x(this.part.end));
    if (Math.min(a, b) > GRAB) return null;
    return a < b ? 'start' : 'end';
  }

  private down(e: PointerEvent): void {
    if (!this.state || (e.button !== 0 && e.button !== 1) || e.offsetX < GUTTER - GRAB) return;
    this.canvas.setPointerCapture(e.pointerId);
    this.panFrom = e.offsetX;
    if (e.button === 1) {
      e.preventDefault();
      this.drag = 'pan';
      return;
    }
    if (this.state.locked) return;
    this.drag = this.handleAt(e.offsetX, e.offsetY) ?? 'seek';
    if (this.drag === 'seek') this.on.seek(this.seconds(e.offsetX));
    else this.dragged = this.part;
  }

  private move(e: PointerEvent): void {
    if (!this.state) return;
    this.hover = { x: e.offsetX, y: e.offsetY };
    const t = this.seconds(e.offsetX);
    if (this.drag === 'seek') this.on.seek(t);
    else if (this.drag === 'pan') {
      const by = ((this.panFrom - e.offsetX) / (this.canvas.clientWidth - GUTTER - 8)) * (this.view.to - this.view.from);
      this.view = clampView({ from: this.view.from + by, to: this.view.to + by }, this.state.duration);
      this.panFrom = e.offsetX;
    } else if (this.drag) {
      const { start, end } = this.part;
      this.dragged = this.drag === 'start' ? { start: Math.min(t, end - 0.2), end } : { start, end: Math.max(t, start + 0.2) };
      this.on.seek(this.drag === 'start' ? this.dragged.start : this.dragged.end);
    }
    this.canvas.style.cursor = this.drag === 'pan' ? 'grabbing' : this.drag === 'start' || this.drag === 'end' || this.handleAt(e.offsetX, e.offsetY) ? 'ew-resize' : 'pointer';
  }

  private up(): void {
    if (this.dragged && this.state) {
      const { start, end } = this.dragged;
      const { trim, duration } = this.state;
      const next = { start: start < 0.02 ? 0 : start, end: end > duration - 0.02 ? Infinity : end };
      if (next.start !== trim.start || next.end !== trim.end) this.on.trim(next);
    }
    this.drag = this.dragged = null;
  }

  private wheel(e: WheelEvent): void {
    if (!this.state) return;
    e.preventDefault();
    const size = this.view.to - this.view.from;
    const raw = e.shiftKey ? e.deltaY || e.deltaX : Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : 0;
    const sideways = wheelPixels(raw, e.deltaMode);
    if (sideways) {
      const by = (sideways / (this.canvas.clientWidth - GUTTER - 8)) * size;
      this.view = clampView({ from: this.view.from + by, to: this.view.to + by }, this.state.duration);
      return;
    }
    const next = Math.min(this.state.duration, Math.max(MIN_VIEW, size * Math.exp(wheelPixels(e.deltaY, e.deltaMode) * (e.ctrlKey ? 0.01 : 0.002))));
    const at = this.seconds(e.offsetX);
    const share = (at - this.view.from) / size;
    this.view = clampView({ from: at - share * next, to: at + (1 - share) * next }, this.state.duration);
  }

  /** Moves with the arrow keys, Home and End. */
  key(e: KeyboardEvent): void {
    if (!this.state || this.state.locked) return;
    const { time, duration } = this.state;
    const step = e.shiftKey ? 1 : 1 / 30;
    const to = { ArrowLeft: time - step, ArrowRight: time + step, Home: this.part.start, End: this.part.end }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    this.on.seek(Math.min(duration, Math.max(0, to)));
  }

  private describe(t: number, y: number): string {
    const s = this.state!;
    const cut = s.cuts.find((c) => Math.abs(this.x(c) - this.x(t)) < 4);
    const click = s.clicks.find((c) => Math.abs(this.x(c) - this.x(t)) < 7);
    const row = s.rows[Math.floor((y - RULER - BAND) / ROW)];
    if (y > RULER + BAND && row) {
      if (click !== undefined && row.label === 'Dancer') return `You clicked the dancer at ${clock(click)}`;
      const span = row.spans.find((q) => t >= q.from && t < q.to);
      return `${row.label}: ${span ? row.names[span.level] : row.empty}`;
    }
    if (cut !== undefined) return 'The camera angle changes here';
    if (y > RULER && !s.locked) return this.handleAt(this.x(t), y) ? 'Drag to change the part that is used' : 'The bright part is used. Drag its ends to change it.';
    return 'Click or drag to move. Scroll to zoom, Shift and scroll to move sideways.';
  }

  private draw(width: number, height: number): void {
    const s = this.state!;
    const { canvas } = this;
    const ratio = devicePixelRatio;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext('2d')!;
    ctx.scale(ratio, ratio);
    const page = getComputedStyle(canvas);
    const colour = (name: string): string => page.getPropertyValue(name).trim();
    const [dim, accent, well, line] = ['--gs-text', '--gs-accent', '--gs-well', '--gs-line'].map(colour) as [string, string, string, string];
    const levels: Record<Level, string> = { good: colour('--gs-ok'), unsure: colour('--unsure'), missing: '#8f3f3a' };
    ctx.font = `700 12px ${colour('--gs-mono')}`;
    ctx.textBaseline = 'middle';
    const right = width - 8;
    const text = (label: string, y: number): void => {
      ctx.fillStyle = dim;
      ctx.fillText(label, 8, y);
    };

    text('Time', RULER / 2);
    text('Used part', RULER + BAND / 2);
    s.rows.forEach((row, i) => text(row.label, RULER + BAND + (i + 0.5) * ROW));

    ctx.save();
    ctx.beginPath();
    ctx.rect(GUTTER - 7, 0, right - GUTTER + 14, height);
    ctx.clip();
    const step = tickStep((this.view.to - this.view.from) / (right - GUTTER));
    for (let i = Math.ceil(this.view.from / step); i * step <= this.view.to; i++) {
      const x = this.x(i * step);
      ctx.fillStyle = line;
      ctx.fillRect(x, RULER - 6, 1, height);
      ctx.fillStyle = dim;
      ctx.fillText(clock(i * step, step < 1 ? 1 : 0), x + 4, RULER / 2);
    }
    const bar = (from: number, to: number, y: number, h: number, fill: string): void => {
      const a = Math.max(GUTTER, this.x(from));
      const b = Math.min(right, this.x(to));
      if (b < a) return;
      ctx.fillStyle = fill;
      ctx.fillRect(a, y, Math.max(1, b - a), h);
    };
    const { start, end } = this.part;
    bar(0, s.duration, RULER + 2, BAND - 4, well);
    bar(start, end, RULER + 2, BAND - 4, colour('--gs-highlight'));
    s.rows.forEach((row, i) => {
      const y = RULER + BAND + i * ROW + 3;
      bar(0, s.duration, y, ROW - 6, well);
      for (const span of row.spans) bar(span.from, span.to, y, ROW - 6, levels[span.level]);
    });
    // what is outside the part is dimmed
    ctx.globalAlpha = 0.45;
    bar(0, start, RULER + BAND, height, '#17191a');
    bar(end, s.duration, RULER + BAND, height, '#17191a');
    ctx.globalAlpha = 1;
    for (const cut of s.cuts) {
      ctx.fillStyle = '#9fb7ff';
      ctx.fillRect(this.x(cut), RULER, 1.5, height);
    }
    const dancer = s.rows.findIndex((r) => r.label === 'Dancer');
    for (const click of s.clicks) {
      const y = RULER + BAND + (dancer + 0.5) * ROW;
      const x = this.x(click);
      ctx.beginPath();
      ctx.moveTo(x, y - 7);
      ctx.lineTo(x + 6, y);
      ctx.lineTo(x, y + 7);
      ctx.lineTo(x - 6, y);
      ctx.fillStyle = '#fff';
      ctx.strokeStyle = '#17191a';
      ctx.fill();
      ctx.stroke();
    }
    for (const [at, side] of [[start, -1], [end, 1]] as const) {
      ctx.fillStyle = accent;
      ctx.fillRect(this.x(at) - (side < 0 ? 0 : 5), RULER, 5, BAND);
    }
    if (this.hover && this.hover.x > GUTTER) {
      ctx.fillStyle = '#ffffff55';
      ctx.fillRect(this.hover.x, 0, 1, height);
    }
    const now = this.x(s.time);
    ctx.fillStyle = '#fff';
    ctx.fillRect(now - 1, 0, 2, height);
    ctx.beginPath();
    ctx.moveTo(now - 6, 0);
    ctx.lineTo(now + 6, 0);
    ctx.lineTo(now, 8);
    ctx.fill();
    ctx.restore();

    canvas.setAttribute('aria-valuemax', s.duration.toFixed(1));
    canvas.setAttribute('aria-valuenow', s.time.toFixed(1));
    canvas.setAttribute('aria-valuetext', clock(s.time));
    const { hover } = this;
    this.note.textContent = hover && hover.x > GUTTER && !this.dragged
      ? `${clock(this.seconds(hover.x), 2)} · ${this.describe(this.seconds(hover.x), hover.y)}`
      : `Using ${clock(start)} to ${clock(end)} (${(end - start).toFixed(1)} seconds)`;
  }
}
