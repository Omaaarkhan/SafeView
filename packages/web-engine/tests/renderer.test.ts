import { describe, expect, it } from 'vitest';
import {
  INPUT_LEN,
  SOFT_DIM_FLOOR,
  SafeViewRenderer,
  SmartDampCpu,
  TILES,
  blackoutGain,
  drawHeatmapOverlay,
  encodeSrgb,
  heatColor,
  softDimGain,
  sourceDimensions,
  SRGB_TO_LINEAR,
} from '../src/index.js';
import { MockCanvas, MockContext2D } from './canvasMocks.js';

function solid(value: number): Uint8ClampedArray {
  const f = new Uint8ClampedArray(INPUT_LEN).fill(value);
  for (let i = 3; i < INPUT_LEN; i += 4) f[i] = 255;
  return f;
}

describe('SmartDampCpu (reference for the WebGL2 shader)', () => {
  it('passes frames through bit-exactly at zero strength', () => {
    const filter = new SmartDampCpu(TILES);
    const input = new Uint8ClampedArray(INPUT_LEN).map((_, i) => (i * 37) % 256);
    const out = new Uint8Array(INPUT_LEN);
    filter.filterFrame(input, out, 0, 0);
    expect(Array.from(out)).toEqual(Array.from(input));
    expect(filter.isDamping).toBe(false);
  });

  it('round-trips sRGB exactly through the linear LUT', () => {
    for (let v = 0; v < 256; v += 1) expect(encodeSrgb(SRGB_TO_LINEAR[v])).toBe(v);
  });

  it('limits a black→white step to the anchored excursion at full strength', () => {
    const filter = new SmartDampCpu(TILES);
    const out = new Uint8Array(INPUT_LEN);
    filter.filterFrame(solid(0), out, 0, 0);
    filter.filterFrame(solid(255), out, 1, 0);
    const y = SRGB_TO_LINEAR[out[0]];
    expect(y).toBeLessThanOrEqual(0.03 + 1e-3);
    expect(y).toBeGreaterThan(0.015);
    // Successive white frames cannot accumulate beyond the anchor (+0.024).
    for (let i = 0; i < 10; i += 1) filter.filterFrame(solid(255), out, 1, 0);
    expect(SRGB_TO_LINEAR[out[0]]).toBeLessThanOrEqual(0.024 + 2e-3);
    filter.flushCut();
    expect(filter.isDamping).toBe(false);
  });

  it('desaturates red toward its linear luminance', () => {
    const filter = new SmartDampCpu(1);
    const out = new Uint8Array(4);
    filter.filterFrame([255, 0, 0, 255], out, 0, 1);
    expect(out[0]).toBe(out[1]);
    expect(out[1]).toBe(out[2]);
    expect(SRGB_TO_LINEAR[out[0]]).toBeCloseTo(0.2126, 2);
  });
});

describe('SafeViewRenderer', () => {
  it('falls back to Canvas 2D when WebGL2 is unavailable and renders all modes', () => {
    const canvas = new MockCanvas(1, 1);
    const renderer = new SafeViewRenderer(canvas as unknown as HTMLCanvasElement);
    expect(renderer.backend).toBe('canvas2d');
    const ctx = canvas.ctx as MockContext2D;
    const source = { width: 320, height: 180, __rgba: solid(200) } as unknown as HTMLCanvasElement;
    expect(renderer.render(source, { mode: 'smart-damp', dampingStrength: 0, redDesatStrength: 0 })).toBe(true);
    expect(canvas.width).toBe(320);
    expect(canvas.height).toBe(180);
    expect(ctx.draws.at(-1)).toMatchObject({ alpha: 1, filter: 'none' });
    renderer.render(source, { mode: 'smart-damp', dampingStrength: 1, redDesatStrength: 1 });
    expect(ctx.draws.at(-1)!.alpha).toBeCloseTo(0.03, 6);
    expect(ctx.draws.at(-1)!.filter).toContain('saturate(0.000)');
    const fillsBefore = ctx.fills;
    renderer.render(source, { mode: 'blackout', dampingStrength: 1, redDesatStrength: 0 });
    expect(ctx.fills).toBe(fillsBefore + 1);
    renderer.render(source, { mode: 'passthrough', dampingStrength: 1, redDesatStrength: 1 });
    expect(ctx.draws.at(-1)).toMatchObject({ alpha: 1, filter: 'none' });
    renderer.flushCut();
    renderer.clear();
    renderer.dispose();
    expect(renderer.backend).toBe('none');
    expect(renderer.render(source, { mode: 'passthrough', dampingStrength: 0, redDesatStrength: 0 })).toBe(false);
  });

  it('reports no backend when no context is available', () => {
    const canvas = { width: 1, height: 1, getContext: () => null, addEventListener() {}, removeEventListener() {} };
    const renderer = new SafeViewRenderer(canvas as unknown as HTMLCanvasElement);
    expect(renderer.backend).toBe('none');
    expect(renderer.render({ width: 2, height: 2 } as HTMLCanvasElement, { mode: 'smart-damp', dampingStrength: 0, redDesatStrength: 0 })).toBe(false);
  });

  it('cleans up partial WebGL2 resources and reports backend none if shader init fails on a locked canvas', () => {
    const deleted: string[] = [];
    const fakeGl = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      ARRAY_BUFFER: 3,
      STATIC_DRAW: 4,
      FLOAT: 5,
      COMPILE_STATUS: 6,
      createVertexArray: () => ({ kind: 'vao' }),
      createBuffer: () => ({ kind: 'buf' }),
      bindVertexArray: () => {},
      bindBuffer: () => {},
      bufferData: () => {},
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      createProgram: () => ({ kind: 'prog' }),
      createShader: () => ({ kind: 'shader' }),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => false,
      getShaderInfoLog: () => 'simulated compile failure',
      isContextLost: () => false,
      deleteShader: () => deleted.push('shader'),
      deleteProgram: () => deleted.push('program'),
      deleteBuffer: () => deleted.push('buffer'),
      deleteVertexArray: () => deleted.push('vao'),
    };
    let locked: string | null = null;
    const lockedCanvas = {
      width: 1,
      height: 1,
      getContext: (type: string) => {
        if (locked && locked !== type) return null; // real HTML canvas spec behavior
        if (type === 'webgl2') {
          locked = 'webgl2';
          return fakeGl;
        }
        return null;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const failed = new SafeViewRenderer(lockedCanvas as unknown as HTMLCanvasElement);
    expect(failed.backend).toBe('none');
    expect(deleted).toContain('buffer');
    expect(deleted).toContain('vao');
    // Fresh canvas with preferWebGL: false recovers cleanly via Canvas 2D.
    const fresh = new MockCanvas(1, 1);
    const recovered = new SafeViewRenderer(fresh as unknown as HTMLCanvasElement, { preferWebGL: false });
    expect(recovered.backend).toBe('canvas2d');
  });

  it('computes dim gains that stay under the strict flash threshold', () => {
    expect(softDimGain(0)).toBe(1);
    expect(softDimGain(1)).toBeCloseTo(SOFT_DIM_FLOOR, 12);
    expect(SOFT_DIM_FLOOR).toBeLessThan(0.07);
    expect(blackoutGain(0)).toBe(1);
    expect(blackoutGain(0.25)).toBe(0);
    expect(blackoutGain(Number.NaN)).toBe(1);
  });

  it('measures every kind of source', () => {
    expect(sourceDimensions({ displayWidth: 1920, displayHeight: 1080 } as unknown as VideoFrame)).toEqual([1920, 1080]);
    expect(sourceDimensions({ videoWidth: 640, videoHeight: 360 } as unknown as HTMLVideoElement)).toEqual([640, 360]);
    expect(sourceDimensions({ width: 48, height: 27 } as unknown as ImageBitmap)).toEqual([48, 27]);
  });
});

describe('drawHeatmapOverlay', () => {
  it('fills one rect per hot tile and skips cold tiles', () => {
    const canvas = new MockCanvas(960, 540);
    const ctx = canvas.getContext('2d')!;
    const heat = new Uint8Array(TILES);
    heat[0] = 255;
    heat[100] = 128;
    heat[200] = 3; // below default threshold
    drawHeatmapOverlay(ctx as unknown as CanvasRenderingContext2D, heat, 48, 27, 960, 540, { gridLines: true });
    expect(ctx.fills).toBe(2);
    expect(heatColor(0)).toEqual([255, 230, 80]);
    expect(heatColor(1)).toEqual([220, 20, 30]);
  });
});
