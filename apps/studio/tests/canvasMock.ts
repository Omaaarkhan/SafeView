/**
 * Symbolic 2D canvas for jsdom. Every canvas carries a 48×27 RGB buffer (the analysis
 * grid resolution); fills, gradients and drawImage (with globalAlpha blending) update it, and
 * getImageData returns it. That is enough to run the real engine pipeline end to end
 * (synthetic source → VideoGuard → Canvas-2D renderer fallback → closed-loop proof readback).
 */
const GW = 48;
const GH = 27;
const CALM: [number, number, number] = [35, 45, 72];

type Rgba = [number, number, number, number];

function parseColor(style: unknown): Rgba {
  if (typeof style !== 'string') return [...CALM, 1]; // gradients / patterns ≈ calm backdrop
  const s = style.trim().toLowerCase();
  const m = s.match(/^rgba?\(([^)]+)\)$/);
  if (m) {
    const parts = m[1].split(',').map((p) => Number.parseFloat(p));
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts.length > 3 ? (parts[3] ?? 1) : 1];
  }
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex.slice(0, 6);
    const n = Number.parseInt(full, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  if (s === 'black') return [0, 0, 0, 1];
  if (s === 'white') return [255, 255, 255, 1];
  return [0, 0, 0, 1];
}

interface State {
  globalAlpha: number;
  fillStyle: unknown;
  filter: string;
}

export class MockContext2D {
  readonly buf = new Float32Array(GW * GH * 3);
  globalAlpha = 1;
  fillStyle: unknown = '#000';
  strokeStyle: unknown = '#000';
  filter = 'none';
  lineWidth = 1;
  imageSmoothingEnabled = true;
  imageSmoothingQuality = 'low';
  globalCompositeOperation = 'source-over';
  private stack: State[] = [];

  constructor(readonly canvas: HTMLCanvasElement) {}

  save(): void {
    this.stack.push({ globalAlpha: this.globalAlpha, fillStyle: this.fillStyle, filter: this.filter });
  }
  restore(): void {
    const s = this.stack.pop();
    if (!s) return;
    this.globalAlpha = s.globalAlpha;
    this.fillStyle = s.fillStyle;
    this.filter = s.filter;
  }

  private blendTile(i: number, rgb: ArrayLike<number>, offset: number, alpha: number): void {
    const o = i * 3;
    for (let c = 0; c < 3; c += 1) this.buf[o + c] = this.buf[o + c] * (1 - alpha) + rgb[offset + c] * alpha;
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    const [r, g, b, a] = parseColor(this.fillStyle);
    const alpha = Math.min(1, Math.max(0, this.globalAlpha * a));
    const cw = this.canvas.width || 1;
    const ch = this.canvas.height || 1;
    const rgb = [r, g, b];
    for (let ty = 0; ty < GH; ty += 1) {
      const cy = ((ty + 0.5) / GH) * ch;
      if (cy < y || cy >= y + h) continue;
      for (let tx = 0; tx < GW; tx += 1) {
        const cx = ((tx + 0.5) / GW) * cw;
        if (cx < x || cx >= x + w) continue;
        this.blendTile(ty * GW + tx, rgb, 0, alpha);
      }
    }
  }

  clearRect(): void {
    this.buf.fill(0);
  }

  drawImage(source: unknown): void {
    const src = contexts.get(source as HTMLCanvasElement);
    if (!src) return;
    const alpha = Math.min(1, Math.max(0, this.globalAlpha));
    for (let i = 0; i < GW * GH; i += 1) this.blendTile(i, src.buf, i * 3, alpha);
  }

  getImageData(_x: number, _y: number, w: number, h: number): { data: Uint8ClampedArray; width: number; height: number } {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const t = Math.min(GH - 1, Math.floor((y / h) * GH)) * GW + Math.min(GW - 1, Math.floor((x / w) * GW));
        const o = (y * w + x) * 4;
        data[o] = this.buf[t * 3];
        data[o + 1] = this.buf[t * 3 + 1];
        data[o + 2] = this.buf[t * 3 + 2];
        data[o + 3] = 255;
      }
    }
    return { data, width: w, height: h };
  }

  putImageData(image: { data: ArrayLike<number>; width: number; height: number }): void {
    for (let ty = 0; ty < GH; ty += 1) {
      for (let tx = 0; tx < GW; tx += 1) {
        const sx = Math.min(image.width - 1, Math.floor(((tx + 0.5) / GW) * image.width));
        const sy = Math.min(image.height - 1, Math.floor(((ty + 0.5) / GH) * image.height));
        const o = (sy * image.width + sx) * 4;
        this.blendTile(ty * GW + tx, [image.data[o], image.data[o + 1], image.data[o + 2]], 0, 1);
      }
    }
  }

  createLinearGradient(): { addColorStop: () => void } {
    return { addColorStop: () => undefined };
  }
  measureText(): { width: number } {
    return { width: 0 };
  }
  fillText(): void {}
  beginPath(): void {}
  closePath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  arc(): void {}
  rect(): void {}
  fill(): void {}
  stroke(): void {}
  setTransform(): void {}
  resetTransform(): void {}
  scale(): void {}
  translate(): void {}

  /** Mean of the buffer in sRGB bytes (test helper). */
  mean(): number {
    let sum = 0;
    for (let i = 0; i < this.buf.length; i += 1) sum += this.buf[i];
    return sum / this.buf.length;
  }
}

const contexts = new WeakMap<HTMLCanvasElement, MockContext2D>();

export function mockContextOf(canvas: HTMLCanvasElement): MockContext2D | undefined {
  return contexts.get(canvas);
}

export function installCanvasMock(): void {
  const proto = HTMLCanvasElement.prototype as unknown as { getContext: (type: string) => unknown };
  proto.getContext = function getContext(this: HTMLCanvasElement, type: string) {
    if (type !== '2d') return null; // no WebGL in jsdom → renderer uses its Canvas 2D path
    let ctx = contexts.get(this);
    if (!ctx) {
      ctx = new MockContext2D(this);
      contexts.set(this, ctx);
    }
    return ctx;
  };
}
