import { GRID_H, GRID_W } from '@safeview/web-engine';
import { SOURCE_HEIGHT, SOURCE_WIDTH } from '../lib/liveEngine';

/** Printable ASCII only, so every glyph comes from the self-hosted face. Space is implicit. */
const GLYPHS = '.:-=+*#%@';
/** Ink coverage used until the real glyphs have been measured (and in tests). */
const FALLBACK_COVERAGE = [0.03, 0.06, 0.08, 0.15, 0.14, 0.2, 0.3, 0.32, 0.38];
const SLASH = 47;
const BACKSLASH = 92;
/** Brightness steps per glyph. */
const SHADES = 32;
const TOP_SHADE = SHADES - 1;
const GAMMA = 2.2;

/** sRGB byte → linear light. */
const LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i += 1) LINEAR[i] = Math.pow(i / 255, GAMMA);
const FONT_STACK = '"JetBrains Mono", ui-monospace, Menlo, Consolas, monospace';
const SPACE = 32;
const HEAT_THRESHOLD = 32;

export type FieldMode = 'idle' | 'video';
/** Idle drawing: a wave that settles flat (the guard), or a burst that gets flagged (the check). */
export type IdleFigure = 'settle' | 'flag';

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/**
 * The stage: a character grid drawn on a canvas.
 *
 * Idle, it draws one line — a square wave that settles into a flat line where the pointer is.
 *
 * Playing, every cell shows the video under it. The amount of light a cell puts on screen is
 * kept proportional to the light in the video: the glyph sets the texture and its shade makes
 * up the difference. A glyph alone has only a few sizes, so without the shade a 2% ripple that
 * happens to straddle two glyphs would repaint the whole stage and look like a flash that is
 * not in the picture. Cells keep their glyph until the video moves well outside its range.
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
  /** Per cell: character code << 5 | shade. */
  private shown = new Uint16Array(0);
  private next = new Uint16Array(0);
  /** Per cell, per side: index into the coverage-sorted glyph list, or 255 for none yet. */
  private held = new Uint8Array(0);
  /** Glyph codes sorted by how much of the cell they ink, with that coverage. */
  private codes: number[] = [];
  private coverage: number[] = [];
  private slashCoverage = 0.1;
  private styles: string[] = [];
  private outPx: Uint8ClampedArray | null = null;
  private rawPx: Uint8ClampedArray | null = null;
  private crop = { sx: 0, sy: 0, sw: SOURCE_WIDTH, sh: SOURCE_HEIGHT };
  private bg = '#000';
  private light = false;
  private boundary = 0.5;
  private target = 0.5;
  private raf = 0;
  private disposed = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly figure: IdleFigure = 'settle',
  ) {
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.sampler = document.createElement('canvas');
    this.sctx = this.sampler.getContext('2d', { willReadFrequently: true });
    this.setTheme(false);
    this.resize();
  }

  get columns(): number {
    return this.cols;
  }

  setTheme(light: boolean): void {
    this.light = light;
    this.bg = light ? '#fff' : '#000';
    this.styles = [];
    for (let q = 0; q < SHADES; q += 1) {
      // Dark theme: white ink at this brightness. Light theme: ink that removes this much light.
      const amount = q / TOP_SHADE;
      const value = light ? Math.pow(1 - Math.pow(amount, GAMMA), 1 / GAMMA) : amount;
      const byte = Math.round(value * 255);
      this.styles.push(`rgb(${byte},${byte},${byte})`);
    }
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
    this.held = new Uint8Array(cells).fill(255);
    this.measure(dpr);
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

  /** Measures how much of a cell each glyph inks, at the current size, and sorts by it. */
  private measure(dpr: number): void {
    const w = Math.max(1, Math.round(this.cw * dpr));
    const h = Math.max(1, Math.round(this.ch * dpr));
    const probe = document.createElement('canvas');
    probe.width = w;
    probe.height = h;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    const inked = (code: number): number => {
      if (!ctx) return 0;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#fff';
      ctx.font = `${this.fontPx * dpr}px ${FONT_STACK}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String.fromCharCode(code), w / 2, h / 2);
      const data = ctx.getImageData(0, 0, w, h).data;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) sum += LINEAR[data[i]];
      return sum / (w * h);
    };
    const measured = Array.from(GLYPHS, (ch, i) => {
      const code = ch.charCodeAt(0);
      const value = inked(code);
      return { code, value: value > 0.002 ? value : FALLBACK_COVERAGE[i] };
    }).sort((x, y) => x.value - y.value);
    this.codes = measured.map((m) => m.code);
    this.coverage = measured.map((m) => m.value);
    const slash = inked(SLASH);
    this.slashCoverage = slash > 0.002 ? slash : 0.1;
  }

  /** Packs a glyph and the shade that makes it put `want` light (0..1 of a cell) on screen. */
  private pack(code: number, want: number, cover: number): number {
    const amount = Math.min(1, want / cover);
    return (code << 5) | Math.round(Math.pow(amount, 1 / GAMMA) * TOP_SHADE);
  }

  private cellCode(px: Uint8ClampedArray, cell: number): number {
    const i = cell * 4;
    const r = px[i];
    const g = px[i + 1];
    const b = px[i + 2];
    const light = 0.2126 * LINEAR[r] + 0.7152 * LINEAR[g] + 0.0722 * LINEAR[b];
    const { coverage, codes } = this;
    const top = coverage.length - 1;
    // Ink to lay down: the light itself on black, the missing light on white.
    const want = (this.light ? 1 - light : light) * coverage[top];
    // Saturated red and its cyan partner are equally bright, so they get their own strokes.
    if (r > 150 && r > g * 2 && r > b * 2) return this.pack(SLASH, want, this.slashCoverage);
    if (r < 90 && g > 150 && b > 150) return this.pack(BACKSLASH, want, this.slashCoverage);
    if (want < 0.0015) {
      this.held[cell] = 255;
      return SPACE << 5;
    }
    let index = this.held[cell];
    // Keep the glyph while it can still show this much light without going faint.
    if (index === 255 || coverage[index] < want || coverage[index] > want * 3) {
      index = top;
      for (let k = 0; k <= top; k += 1) {
        if (coverage[k] >= want * 1.3) {
          index = k;
          break;
        }
      }
      this.held[cell] = index;
    }
    return this.pack(codes[index], want, coverage[index]);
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
        let code = px ? this.cellCode(px, cell) : SPACE << 5;
        if (heat) {
          const tileCol = clamp(Math.floor(((crop.sx + ((c + 0.5) / cols) * crop.sw) / SOURCE_WIDTH) * GRID_W), 0, GRID_W - 1);
          const value = heat[tileRow + tileCol];
          // Flagged tiles print their intensity, 1–9.
          if (value >= HEAT_THRESHOLD) code = ((48 + Math.min(9, 1 + Math.floor((value - HEAT_THRESHOLD) / 28))) << 5) | TOP_SHADE;
        }
        next[cell] = code;
      }
    }
  }

  /**
   * One trace across the stage. `settle`: a square wave that loses height and runs flat past
   * the boundary. `flag`: a flat line with one burst of square wave, marked underneath.
   */
  private composeIdle(): void {
    const { cols, rows, next } = this;
    next.fill(SPACE << 5);
    const bar = (124 << 5) | TOP_SHADE; // "|"
    const flat = (95 << 5) | TOP_SHADE; // "_"
    const mark = (94 << 5) | TOP_SHADE; // "^"
    const flag = this.figure === 'flag';
    const mid = Math.floor(rows * 0.62);
    const amp = Math.max(2, Math.floor(rows * 0.17));
    const half = Math.max(4, Math.round(cols / 22));
    const settle = half * 6;
    const edge = this.boundary * cols;
    // The flagged burst: a whole number of cycles centred on the boundary.
    const first = Math.max(1, Math.round(edge / half) - 4);
    const last = first + 7;
    let prev = flag ? mid + amp : mid;
    for (let c = 0; c < cols; c += 1) {
      const segment = Math.floor(c / half);
      let level: number;
      if (flag) {
        const inside = segment >= first && segment <= last;
        level = inside && (segment - first) % 2 === 0 ? mid - amp : mid + amp;
        const markRow = mid + amp + 2;
        if (segment >= first && segment <= last + 1 && markRow < rows && (c > first * half || segment > first)) {
          if (c <= (last + 1) * half) next[markRow * cols + c] = mark;
        }
      } else {
        const centre = (segment + 0.5) * half;
        const height = Math.round(amp * clamp((edge - centre) / settle, 0, 1));
        level = segment % 2 === 0 ? mid - height : mid + height;
      }
      if (c > 0 && level !== prev) {
        for (let r = Math.min(level, prev) + 1; r <= Math.max(level, prev); r += 1) {
          if (r >= 0 && r < rows) next[r * cols + c] = bar;
        }
        if (level < prev && level >= 0) next[level * cols + c] = flat;
      } else if (level >= 0 && level < rows) {
        next[level * cols + c] = flat;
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
    let shade = -1;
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
        if (code >> 5 === SPACE) continue;
        if ((code & TOP_SHADE) !== shade) {
          shade = code & TOP_SHADE;
          ctx.fillStyle = this.styles[shade];
        }
        ctx.fillText(String.fromCharCode(code >> 5), ox + (c + 0.5) * cw, y);
      }
    }
  }
}
