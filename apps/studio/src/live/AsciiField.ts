import { GRID_H, GRID_W } from '@safeview/web-engine';
import { SOURCE_HEIGHT, SOURCE_WIDTH } from '../lib/liveEngine';

/** Sparse → dense. Printable ASCII only, so every glyph comes from the self-hosted face. */
const RAMP = ' .:-=+*#%@';
const FONT_STACK = '"JetBrains Mono", ui-monospace, Menlo, Consolas, monospace';
const SPACE = 32;
const HEAT_THRESHOLD = 32;

export type FieldMode = 'idle' | 'video';

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/**
 * The stage: a character grid drawn on a canvas.
 *
 * Idle, it draws one line — a square wave that settles into a flat line where the pointer is.
 * Playing, every cell is a glyph chosen from the brightness of the guarded (or raw) video
 * under it. Only cells whose glyph changed are redrawn.
 */
export class AsciiField {
  mode: FieldMode = 'idle';
  /** Fraction of the width showing the raw source (left of the divider); null hides raw entirely. */
  split: number | null = null;
  /** 48×27 tile hazard intensities for the frame on screen, or null to hide them. */
  heat: Uint8Array | null = null;

  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly sampler: HTMLCanvasElement;
  private readonly sctx: CanvasRenderingContext2D | null;
  private cols = 0;
  private rows = 0;
  private cw = 0;
  private ch = 0;
  private ox = 0;
  private oy = 0;
  private fontPx = 12;
  private shown = new Uint16Array(0);
  private next = new Uint16Array(0);
  private outPx: Uint8ClampedArray | null = null;
  private rawPx: Uint8ClampedArray | null = null;
  private crop = { sx: 0, sy: 0, sw: SOURCE_WIDTH, sh: SOURCE_HEIGHT };
  private fg = '#fff';
  private bg = '#000';
  private light = false;
  private boundary = 0.5;
  private target = 0.5;
  private raf = 0;
  private disposed = false;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.sampler = document.createElement('canvas');
    this.sctx = this.sampler.getContext('2d', { willReadFrequently: true });
    this.resize();
  }

  get columns(): number {
    return this.cols;
  }

  setTheme(light: boolean): void {
    this.light = light;
    this.fg = light ? '#000' : '#fff';
    this.bg = light ? '#fff' : '#000';
    this.invalidate();
    this.paint();
  }

  /** Re-measures the grid from the canvas' CSS box. Safe to call any time. */
  resize(): void {
    const ctx = this.ctx;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (!ctx || w <= 0 || h <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.fontPx = clamp(w / 78, 10, 15);
    // Whole device pixels per cell, so cleared cells never leave antialiased seams.
    const cwDev = Math.max(4, Math.round(this.fontPx * 0.6 * dpr));
    this.cw = cwDev / dpr;
    this.ch = this.cw * 2;
    this.cols = Math.ceil(w / this.cw);
    this.rows = Math.ceil(h / this.ch);
    this.ox = Math.round(((w - this.cols * this.cw) / 2) * dpr) / dpr;
    this.oy = Math.round(((h - this.rows * this.ch) / 2) * dpr) / dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cells = this.cols * this.rows;
    this.shown = new Uint16Array(cells);
    this.next = new Uint16Array(cells);
    this.sampler.width = this.cols;
    this.sampler.height = this.rows;
    // The grid is a centre crop of the 16:9 source ("cover").
    const fieldAspect = (this.cols * this.cw) / (this.rows * this.ch);
    const srcAspect = SOURCE_WIDTH / SOURCE_HEIGHT;
    if (fieldAspect >= srcAspect) {
      const sh = SOURCE_WIDTH / fieldAspect;
      this.crop = { sx: 0, sy: (SOURCE_HEIGHT - sh) / 2, sw: SOURCE_WIDTH, sh };
    } else {
      const sw = SOURCE_HEIGHT * fieldAspect;
      this.crop = { sx: (SOURCE_WIDTH - sw) / 2, sy: 0, sw, sh: SOURCE_HEIGHT };
    }
    this.outPx = null;
    this.rawPx = null;
    this.invalidate();
    this.paint();
  }

  /** Reads the guarded frame (and the raw one, when shown) and repaints. Call right after a render. */
  frame(output: CanvasImageSource, raw: CanvasImageSource | null): void {
    if (this.cols === 0 || this.mode !== 'video') return;
    this.outPx = this.read(output);
    if (raw && this.split !== null) this.rawPx = this.read(raw);
    this.paint();
  }

  /** Refreshes only the raw half (used when raw is revealed while paused). */
  sampleRaw(raw: CanvasImageSource): void {
    if (this.cols === 0) return;
    this.rawPx = this.read(raw);
    this.paint();
  }

  /** Drops the frames on screen (scenario change). */
  clear(): void {
    this.outPx = null;
    this.rawPx = null;
    this.paint();
  }

  /** Idle only: where the wave settles, as a fraction of the width. */
  setPointer(fraction: number): void {
    this.target = clamp(fraction, 0.12, 0.92);
    if (this.mode !== 'idle' || this.raf || this.disposed) return;
    const tick = (): void => {
      this.raf = 0;
      if (this.disposed || this.mode !== 'idle') return;
      const delta = this.target - this.boundary;
      this.boundary = Math.abs(delta) < 0.002 ? this.target : this.boundary + delta * 0.14;
      this.paint();
      if (this.boundary !== this.target) this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  paint(): void {
    if (this.disposed || !this.ctx || this.cols === 0) return;
    if (this.mode === 'idle') this.composeIdle();
    else this.composeVideo();
    this.flush();
  }

  dispose(): void {
    this.disposed = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  // ------------------------------------------------------------ internals

  private invalidate(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    this.shown.fill(0xffff);
    ctx.fillStyle = this.bg;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private read(source: CanvasImageSource): Uint8ClampedArray | null {
    const sctx = this.sctx;
    if (!sctx) return null;
    try {
      const { sx, sy, sw, sh } = this.crop;
      sctx.drawImage(source, sx, sy, sw, sh, 0, 0, this.cols, this.rows);
      return sctx.getImageData(0, 0, this.cols, this.rows).data;
    } catch {
      return null;
    }
  }

  private glyph(px: Uint8ClampedArray, i: number): number {
    const r = px[i];
    const g = px[i + 1];
    const b = px[i + 2];
    // Saturated red and its cyan partner have the same brightness, so they get their own strokes.
    if (r > 150 && r > g * 2 && r > b * 2) return 47; // "/"
    if (r < 90 && g > 150 && b > 150) return 92; // "\"
    const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const top = RAMP.length - 1;
    // Lift the shadows: the calm scenes are dark, and a straight mapping flattens them to one glyph.
    const level = Math.min(top, Math.floor(Math.pow(luma, 0.6) * RAMP.length));
    return RAMP.charCodeAt(this.light ? top - level : level);
  }

  private composeVideo(): void {
    const { cols, rows, next, crop } = this;
    const divider = this.split === null ? -1 : Math.round(this.split * cols);
    const heat = this.heat;
    for (let r = 0; r < rows; r += 1) {
      const tileRow = heat
        ? clamp(Math.floor(((crop.sy + ((r + 0.5) / rows) * crop.sh) / SOURCE_HEIGHT) * GRID_H), 0, GRID_H - 1) * GRID_W
        : 0;
      for (let c = 0; c < cols; c += 1) {
        const cell = r * cols + c;
        const px = c < divider ? this.rawPx : this.outPx;
        let code = px ? this.glyph(px, cell * 4) : SPACE;
        if (heat) {
          const tileCol = clamp(Math.floor(((crop.sx + ((c + 0.5) / cols) * crop.sw) / SOURCE_WIDTH) * GRID_W), 0, GRID_W - 1);
          const value = heat[tileRow + tileCol];
          // Flagged tiles print their intensity, 1–9.
          if (value >= HEAT_THRESHOLD) code = 48 + Math.min(9, 1 + Math.floor((value - HEAT_THRESHOLD) / 28));
        }
        next[cell] = code;
      }
    }
  }

  /** One trace across the stage: a square wave that loses height and runs flat past the boundary. */
  private composeIdle(): void {
    const { cols, rows, next } = this;
    next.fill(SPACE);
    const mid = Math.floor(rows * 0.62);
    const amp = Math.max(2, Math.floor(rows * 0.17));
    const half = Math.max(4, Math.round(cols / 22));
    const settle = half * 6;
    const edge = this.boundary * cols;
    let prev = mid;
    for (let c = 0; c < cols; c += 1) {
      const segment = Math.floor(c / half);
      const centre = (segment + 0.5) * half;
      const height = Math.round(amp * clamp((edge - centre) / settle, 0, 1));
      const level = segment % 2 === 0 ? mid - height : mid + height;
      if (c > 0 && level !== prev) {
        for (let r = Math.min(level, prev) + 1; r <= Math.max(level, prev); r += 1) {
          if (r >= 0 && r < rows) next[r * cols + c] = 124; // "|"
        }
        if (level < prev && level >= 0) next[level * cols + c] = 95;
      } else if (level >= 0 && level < rows) {
        next[level * cols + c] = 95; // "_"
      }
      prev = level;
    }
  }

  private flush(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const { cols, rows, cw, ch, ox, oy, shown, next } = this;
    ctx.fillStyle = this.bg;
    let dirty = false;
    for (let i = 0; i < next.length; i += 1) {
      if (next[i] === shown[i]) continue;
      dirty = true;
      ctx.fillRect(ox + (i % cols) * cw, oy + Math.floor(i / cols) * ch, cw, ch);
    }
    if (!dirty) return;
    ctx.fillStyle = this.fg;
    ctx.font = `${this.fontPx}px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let r = 0; r < rows; r += 1) {
      const y = oy + (r + 0.5) * ch;
      for (let c = 0; c < cols; c += 1) {
        const i = r * cols + c;
        const code = next[i];
        if (code === shown[i]) continue;
        shown[i] = code;
        if (code !== SPACE) ctx.fillText(String.fromCharCode(code), ox + (c + 0.5) * cw, y);
      }
    }
  }
}
