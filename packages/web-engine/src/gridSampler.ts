import { GRID_H, GRID_W } from './constants.js';
import type { RenderSource } from './renderer.js';
import { sourceDimensions } from './renderer.js';

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function createCanvas(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw new Error('No canvas implementation available');
}

function context2d(canvas: AnyCanvas, willReadFrequently: boolean): Ctx2D {
  const ctx = (canvas as HTMLCanvasElement).getContext('2d', { willReadFrequently, alpha: false }) as Ctx2D | null;
  if (!ctx) throw new Error('2D canvas context unavailable');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return ctx;
}

/** Result of sampling a frame into the analysis grid. */
export interface GridSample {
  /** 48×27 RGBA bytes (reused buffer — copy if you keep it). */
  rgba: Uint8ClampedArray;
  /** Sum of RGB bytes; 0 means the readback was fully black (possible DRM output). */
  energy: number;
}

/**
 * Downsamples any frame source into the 48×27 analysis grid. A GPU-side intermediate
 * (4× the grid) averages many source pixels per tile before the tiny CPU readback,
 * so `getImageData` only ever transfers 5,184 bytes.
 *
 * Throws a `SecurityError` DOMException for tainted (cross-origin, non-CORS) sources.
 */
export class GridSampler {
  readonly width: number;
  readonly height: number;
  private readonly stage: AnyCanvas;
  private readonly stageCtx: Ctx2D;
  private readonly grid: AnyCanvas;
  private readonly gridCtx: Ctx2D;

  constructor(width = GRID_W, height = GRID_H) {
    this.width = width;
    this.height = height;
    this.stage = createCanvas(width * 4, height * 4);
    this.stageCtx = context2d(this.stage, false);
    this.grid = createCanvas(width, height);
    this.gridCtx = context2d(this.grid, true);
  }

  sample(source: RenderSource): GridSample | null {
    const [w, h] = sourceDimensions(source);
    if (!(w > 0 && h > 0)) return null;
    const stageW = this.stage.width;
    const stageH = this.stage.height;
    let rgba: Uint8ClampedArray;
    if (typeof ImageData !== 'undefined' && source instanceof ImageData && w === this.width && h === this.height) {
      rgba = source.data;
    } else {
      let drawable = source as CanvasImageSource;
      if (typeof ImageData !== 'undefined' && source instanceof ImageData) {
        // putImageData cannot scale: stage the pixels on a canvas of their own size first.
        const temp = createCanvas(w, h);
        context2d(temp, false).putImageData(source, 0, 0);
        drawable = temp as CanvasImageSource;
      }
      this.stageCtx.drawImage(drawable, 0, 0, stageW, stageH);
      this.gridCtx.drawImage(this.stage as CanvasImageSource, 0, 0, this.width, this.height);
      rgba = this.gridCtx.getImageData(0, 0, this.width, this.height).data;
    }
    let energy = 0;
    for (let i = 0; i < rgba.length; i += 4) energy += rgba[i] + rgba[i + 1] + rgba[i + 2];
    return { rgba, energy };
  }
}

/** True for a DOMException / Error named `SecurityError` (tainted canvas). */
export function isSecurityError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name: unknown }).name === 'SecurityError'
  );
}
