import {
  LUMA_COEFFICIENTS,
  MAX_ANCHORED_EXCURSION,
  anchoredExcursion,
  maxLumaSlew,
  unit,
} from './constants.js';
import type { MitigationMode, RendererBackend } from './types.js';

/** Linear-light floor reached by `soft-dim` at full strength (below even the strict 0.07 threshold). */
export const SOFT_DIM_FLOOR = 0.06;

/** Linear gain applied by `soft-dim` at a damping strength. */
export function softDimGain(strength: number): number {
  return 1 - unit(strength) * (1 - SOFT_DIM_FLOOR);
}

/** Linear gain applied by `blackout`: fully black once strength reaches 0.25 (~16 ms into the attack). */
export function blackoutGain(strength: number): number {
  return Math.min(Math.max(1 - 4 * unit(strength), 0), 1);
}

export interface RenderParams {
  mode: MitigationMode;
  dampingStrength: number;
  redDesatStrength: number;
}

/** Any source accepted by `texImage2D` / `drawImage` (VideoFrame, video, canvas, ImageBitmap, ImageData …). */
export type RenderSource = CanvasImageSource | ImageData | VideoFrame;

export interface SafeViewRendererOptions {
  /** Try WebGL2 first (default true). Set false to force the 2D fallback. */
  preferWebGL?: boolean;
  /** Resize the canvas backing store to the source size (default true). */
  resizeCanvas?: boolean;
  onContextLost?: () => void;
  onContextRestored?: () => void;
}

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Width/height of any renderable source. */
export function sourceDimensions(source: RenderSource): [number, number] {
  const s = source as unknown as Record<string, number | undefined>;
  if (typeof s.displayWidth === 'number' && typeof s.displayHeight === 'number') {
    return [s.displayWidth, s.displayHeight]; // VideoFrame
  }
  if (typeof s.videoWidth === 'number' && typeof s.videoHeight === 'number') {
    return [s.videoWidth, s.videoHeight]; // HTMLVideoElement
  }
  if (typeof s.naturalWidth === 'number' && s.naturalWidth > 0) {
    return [s.naturalWidth, s.naturalHeight ?? 0]; // HTMLImageElement
  }
  const width = s.width as unknown;
  const height = s.height as unknown;
  if (typeof width === 'number' && typeof height === 'number') return [width, height];
  // SVGImageElement: animated lengths
  const svgW = (width as { baseVal?: { value: number } } | undefined)?.baseVal?.value ?? 0;
  const svgH = (height as { baseVal?: { value: number } } | undefined)?.baseVal?.value ?? 0;
  return [svgW, svgH];
}

const [KR, KG, KB] = LUMA_COEFFICIENTS;
const GLSL_COMMON = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 v_uv;
out vec4 o_color;
const vec3 LUMA = vec3(${KR.toFixed(4)}, ${KG.toFixed(4)}, ${KB.toFixed(4)});
float toLinear1(float s) { return s <= 0.04045 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4); }
vec3 toLinear(vec3 s) { return vec3(toLinear1(s.r), toLinear1(s.g), toLinear1(s.b)); }
float toSrgb1(float l) { return l <= 0.0031308 ? l * 12.92 : 1.055 * pow(l, 1.0 / 2.4) - 0.055; }
vec3 toSrgb(vec3 l) { return clamp(vec3(toSrgb1(l.r), toSrgb1(l.g), toSrgb1(l.b)), 0.0, 1.0); }
`;

const VERTEX_SHADER = /* glsl */ `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

/** Captures per-pixel anchor luminance from the previously displayed frame (attack onset). */
const ANCHOR_SHADER = `${GLSL_COMMON}
uniform sampler2D u_prev;
uniform bool u_encode;
void main() {
  float y = dot(toLinear(texture(u_prev, v_uv).rgb), LUMA);
  o_color = u_encode ? vec4(toSrgb1(clamp(y, 0.0, 1.0)), 0.0, 0.0, 1.0) : vec4(y, 0.0, 0.0, 1.0);
}
`;

/**
 * Exact per-pixel port of `SmartDampFilter::filter_frame` (mitigation.rs):
 * red desaturation toward linear Y, anchored excursion clamp, slew clamp around the
 * previous displayed luminance, then black/white mixing that reaches the target Y
 * without clipping channels independently.
 */
const FILTER_SHADER = `${GLSL_COMMON}
uniform sampler2D u_src;
uniform sampler2D u_prev;
uniform sampler2D u_anchor;
uniform int u_mode;          // 0 smart-damp, 1 gain (soft-dim / blackout), 2 copy
uniform bool u_hasPrev;
uniform bool u_anchorEncoded;
uniform float u_desat;
uniform float u_slew;
uniform float u_excursion;
uniform float u_gain;
void main() {
  vec4 src = texture(u_src, v_uv);
  if (u_mode == 2) { o_color = src; return; }
  vec3 rgb = toLinear(src.rgb);
  float y = dot(rgb, LUMA);
  rgb += (vec3(y) - rgb) * u_desat;
  if (u_mode == 0) {
    vec3 prevSrgb = u_hasPrev ? texture(u_prev, v_uv).rgb : src.rgb;
    float prevY = dot(toLinear(prevSrgb), LUMA);
    float stored = texture(u_anchor, v_uv).r;
    float anchor = u_anchorEncoded ? toLinear1(stored) : stored;
    float target = clamp(y, anchor - u_excursion, anchor + u_excursion);
    target = clamp(target, prevY - u_slew, prevY + u_slew);
    if (target < y) {
      rgb *= target / y;
    } else if (y < 1.0) {
      rgb += (vec3(1.0) - rgb) * ((target - y) / (1.0 - y));
    }
  } else {
    rgb *= u_gain;
  }
  o_color = vec4(toSrgb(rgb), src.a);
}
`;

/** Presents an image-space texture to the default framebuffer (flipping Y). */
const BLIT_SHADER = `${GLSL_COMMON}
uniform sampler2D u_tex;
void main() { o_color = texture(u_tex, vec2(v_uv.x, 1.0 - v_uv.y)); }
`;

interface Target {
  tex: WebGLTexture;
  fbo: WebGLFramebuffer;
}

interface GlState {
  gl: WebGL2RenderingContext;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  anchorProgram: WebGLProgram;
  filterProgram: WebGLProgram;
  blitProgram: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
  floatAnchor: boolean;
  sourceTex: WebGLTexture | null;
  prev: Target | null;
  next: Target | null;
  anchor: Target | null;
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('createShader failed');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`SafeView shader compile failed: ${log}`);
  }
  return shader;
}

function link(gl: WebGL2RenderingContext, fragment: string): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error('createProgram failed');
  let vs: WebGLShader | null = null;
  let fs: WebGLShader | null = null;
  try {
    vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    fs = compile(gl, gl.FRAGMENT_SHADER, fragment);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, 'a_pos');
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    vs = null;
    fs = null;
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
      throw new Error(`SafeView program link failed: ${gl.getProgramInfoLog(program)}`);
    }
    return program;
  } catch (error) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    gl.deleteProgram(program);
    throw error;
  }
}

/**
 * GPU renderer for delayed frames. WebGL2 runs the exact Smart Damp math per pixel with
 * ping-pong framebuffers (`prev` → `next`) plus an anchor target captured at attack onset.
 * Falls back to an approximate Canvas 2D path when WebGL2 is unavailable.
 */
export class SafeViewRenderer {
  readonly canvas: AnyCanvas;
  private readonly options: Required<Pick<SafeViewRendererOptions, 'resizeCanvas'>> & SafeViewRendererOptions;
  private state: GlState | null = null;
  private ctx2d: Ctx2D | null = null;
  private backendValue: RendererBackend = 'none';
  private width = 0;
  private height = 0;
  private hasPrevious = false;
  private wasDamping = false;
  private contextLost = false;
  private disposed = false;
  private readonly onLost = (event: Event) => {
    event.preventDefault();
    this.contextLost = true;
    this.state = null;
    this.width = 0;
    this.height = 0;
    this.flushCut();
    this.options.onContextLost?.();
  };
  private readonly onRestored = () => {
    this.contextLost = false;
    try {
      this.initWebGL();
      this.options.onContextRestored?.();
    } catch {
      this.backendValue = 'none';
    }
  };

  constructor(canvas: AnyCanvas, options: SafeViewRendererOptions = {}) {
    this.canvas = canvas;
    this.options = { resizeCanvas: true, ...options };
    if (options.preferWebGL !== false) {
      try {
        this.initWebGL();
      } catch {
        this.state = null;
      }
    }
    if (!this.state) {
      const ctx = (canvas as HTMLCanvasElement).getContext('2d', { alpha: false }) as Ctx2D | null;
      if (ctx) {
        this.ctx2d = ctx;
        this.backendValue = 'canvas2d';
      }
    }
    if (this.backendValue === 'webgl2') {
      canvas.addEventListener('webglcontextlost', this.onLost as EventListener, false);
      canvas.addEventListener('webglcontextrestored', this.onRestored as EventListener, false);
    }
  }

  get backend(): RendererBackend {
    return this.backendValue;
  }

  get isContextLost(): boolean {
    return this.contextLost;
  }

  get size(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  /** Clears temporal state (previous frame + damping onset), e.g. after a seek or cut. */
  flushCut(): void {
    this.hasPrevious = false;
    this.wasDamping = false;
  }

  /** Renders one delayed frame. Returns false when nothing could be drawn. */
  render(source: RenderSource, params: RenderParams): boolean {
    if (this.disposed || this.contextLost) return false;
    const [w, h] = sourceDimensions(source);
    if (!(w > 0 && h > 0)) return false;
    if (this.state) return this.renderWebGL(source, w, h, params);
    if (this.ctx2d) return this.render2D(source, w, h, params);
    return false;
  }

  /** Clears the output to black and resets temporal state. */
  clear(): void {
    this.flushCut();
    if (this.state && !this.contextLost) {
      const { gl } = this.state;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else if (this.ctx2d) {
      this.ctx2d.save();
      this.ctx2d.globalAlpha = 1;
      this.ctx2d.fillStyle = '#000';
      this.ctx2d.fillRect(0, 0, this.canvas.width, this.canvas.height);
      this.ctx2d.restore();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener('webglcontextlost', this.onLost as EventListener);
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored as EventListener);
    if (this.state && !this.contextLost) {
      const s = this.state;
      const { gl } = s;
      this.deleteTargets();
      gl.deleteProgram(s.anchorProgram);
      gl.deleteProgram(s.filterProgram);
      gl.deleteProgram(s.blitProgram);
      gl.deleteBuffer(s.buffer);
      gl.deleteVertexArray(s.vao);
    }
    this.state = null;
    this.ctx2d = null;
    this.backendValue = 'none';
  }

  // ---------------------------------------------------------------- WebGL2

  private initWebGL(): void {
    const gl = (this.canvas as HTMLCanvasElement).getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('WebGL2 unavailable');
    let vao: WebGLVertexArrayObject | null = null;
    let buffer: WebGLBuffer | null = null;
    let anchorProgram: WebGLProgram | null = null;
    let filterProgram: WebGLProgram | null = null;
    let blitProgram: WebGLProgram | null = null;
    try {
      vao = gl.createVertexArray();
      buffer = gl.createBuffer();
      if (!vao || !buffer) throw new Error('WebGL2 allocation failed');
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);

      anchorProgram = link(gl, ANCHOR_SHADER);
      filterProgram = link(gl, FILTER_SHADER);
      blitProgram = link(gl, BLIT_SHADER);
    } catch (error) {
      if (blitProgram) gl.deleteProgram(blitProgram);
      if (filterProgram) gl.deleteProgram(filterProgram);
      if (anchorProgram) gl.deleteProgram(anchorProgram);
      if (buffer) gl.deleteBuffer(buffer);
      if (vao) gl.deleteVertexArray(vao);
      throw error;
    }
    const uniforms: Record<string, WebGLUniformLocation | null> = {};
    for (const name of ['u_prev', 'u_encode']) {
      uniforms[`anchor.${name}`] = gl.getUniformLocation(anchorProgram, name);
    }
    for (const name of [
      'u_src',
      'u_prev',
      'u_anchor',
      'u_mode',
      'u_hasPrev',
      'u_anchorEncoded',
      'u_desat',
      'u_slew',
      'u_excursion',
      'u_gain',
    ]) {
      uniforms[`filter.${name}`] = gl.getUniformLocation(filterProgram, name);
    }
    uniforms['blit.u_tex'] = gl.getUniformLocation(blitProgram, 'u_tex');

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    this.state = {
      gl,
      vao,
      buffer,
      anchorProgram,
      filterProgram,
      blitProgram,
      uniforms,
      floatAnchor: !!gl.getExtension('EXT_color_buffer_float'),
      sourceTex: null,
      prev: null,
      next: null,
      anchor: null,
    };
    this.backendValue = 'webgl2';
    this.width = 0;
    this.height = 0;
    this.flushCut();
  }

  private createTexture(gl: WebGL2RenderingContext, w: number, h: number, float: boolean): WebGLTexture {
    const tex = gl.createTexture();
    if (!tex) throw new Error('createTexture failed');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (float) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, w, h, 0, gl.RED, gl.HALF_FLOAT, null);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    return tex;
  }

  private createTarget(gl: WebGL2RenderingContext, w: number, h: number, float: boolean): Target {
    const tex = this.createTexture(gl, w, h, float);
    const fbo = gl.createFramebuffer();
    if (!fbo) throw new Error('createFramebuffer failed');
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      throw new Error(`Incomplete framebuffer (0x${status.toString(16)})`);
    }
    return { tex, fbo };
  }

  private deleteTargets(): void {
    const s = this.state;
    if (!s) return;
    const { gl } = s;
    for (const target of [s.prev, s.next, s.anchor]) {
      if (target) {
        gl.deleteFramebuffer(target.fbo);
        gl.deleteTexture(target.tex);
      }
    }
    if (s.sourceTex) gl.deleteTexture(s.sourceTex);
    s.prev = s.next = s.anchor = null;
    s.sourceTex = null;
  }

  private allocate(w: number, h: number): void {
    const s = this.state!;
    const { gl } = s;
    this.deleteTargets();
    s.sourceTex = this.createTexture(gl, w, h, false);
    s.prev = this.createTarget(gl, w, h, false);
    s.next = this.createTarget(gl, w, h, false);
    try {
      s.anchor = this.createTarget(gl, w, h, s.floatAnchor);
    } catch {
      s.floatAnchor = false;
      s.anchor = this.createTarget(gl, w, h, false);
    }
    this.width = w;
    this.height = h;
    this.flushCut();
  }

  private renderWebGL(source: RenderSource, w: number, h: number, params: RenderParams): boolean {
    const s = this.state!;
    const { gl, uniforms: u } = s;
    if (gl.isContextLost()) return false;
    if (this.options.resizeCanvas && (this.canvas.width !== w || this.canvas.height !== h)) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    if (w !== this.width || h !== this.height || !s.sourceTex) this.allocate(w, h);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, s.sourceTex);
    // Throws SecurityError for tainted (cross-origin) sources; callers handle it.
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source as TexImageSource);

    const strength = unit(params.dampingStrength);
    const desat = unit(params.redDesatStrength);
    let mode = 2; // copy
    let gain = 1;
    if (params.mode === 'smart-damp') {
      mode = strength === 0 && desat === 0 ? 2 : 0;
    } else if (params.mode === 'soft-dim' || params.mode === 'blackout') {
      gain = params.mode === 'soft-dim' ? softDimGain(strength) : blackoutGain(strength);
      mode = gain === 1 && desat === 0 ? 2 : 1;
    }

    gl.bindVertexArray(s.vao);
    gl.viewport(0, 0, w, h);

    if (mode === 0 && !this.wasDamping) {
      // Attack onset: anchor = luminance of the previous displayed frame (or this input).
      gl.bindFramebuffer(gl.FRAMEBUFFER, s.anchor!.fbo);
      gl.useProgram(s.anchorProgram);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.hasPrevious ? s.prev!.tex : s.sourceTex);
      gl.uniform1i(u['anchor.u_prev'], 1);
      gl.uniform1i(u['anchor.u_encode'], s.floatAnchor ? 0 : 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, s.next!.fbo);
    gl.useProgram(s.filterProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, s.sourceTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, s.prev!.tex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, s.anchor!.tex);
    gl.uniform1i(u['filter.u_src'], 0);
    gl.uniform1i(u['filter.u_prev'], 1);
    gl.uniform1i(u['filter.u_anchor'], 2);
    gl.uniform1i(u['filter.u_mode'], mode);
    gl.uniform1i(u['filter.u_hasPrev'], this.hasPrevious ? 1 : 0);
    gl.uniform1i(u['filter.u_anchorEncoded'], s.floatAnchor ? 0 : 1);
    gl.uniform1f(u['filter.u_desat'], desat);
    gl.uniform1f(u['filter.u_slew'], maxLumaSlew(strength));
    gl.uniform1f(u['filter.u_excursion'], anchoredExcursion(strength));
    gl.uniform1f(u['filter.u_gain'], gain);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(s.blitProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, s.next!.tex);
    gl.uniform1i(u['blit.u_tex'], 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);

    const displayed = s.next!;
    s.next = s.prev;
    s.prev = displayed;
    this.hasPrevious = true;
    this.wasDamping = mode === 0;
    return true;
  }

  // ---------------------------------------------------------------- Canvas 2D fallback

  /**
   * Approximation for environments without WebGL2: temporal low-pass via alpha blending
   * with the previous output (alpha = max luma slew) plus CSS-filter desaturation and
   * contrast compression; dim modes overlay black at the sRGB-equivalent of the gain.
   */
  private render2D(source: RenderSource, w: number, h: number, params: RenderParams): boolean {
    const ctx = this.ctx2d!;
    if (this.options.resizeCanvas && (this.canvas.width !== w || this.canvas.height !== h)) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.flushCut();
    }
    this.width = w;
    this.height = h;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const strength = unit(params.dampingStrength);
    const desat = unit(params.redDesatStrength);
    const supportsFilter = 'filter' in ctx;
    ctx.save();
    const draw = (): void => {
      if (typeof ImageData !== 'undefined' && source instanceof ImageData) {
        ctx.putImageData(source, 0, 0);
      } else {
        ctx.drawImage(source as CanvasImageSource, 0, 0, cw, ch);
      }
    };

    if (params.mode === 'smart-damp' && (strength > 0 || desat > 0)) {
      if (supportsFilter) {
        ctx.filter = `saturate(${(1 - desat).toFixed(3)}) contrast(${(1 - 0.85 * strength).toFixed(3)})`;
      }
      ctx.globalAlpha = this.hasPrevious ? Math.max(maxLumaSlew(strength), MAX_ANCHORED_EXCURSION) : 1;
      draw();
      this.wasDamping = true;
    } else if ((params.mode === 'soft-dim' || params.mode === 'blackout') && (strength > 0 || desat > 0)) {
      if (supportsFilter && desat > 0) ctx.filter = `saturate(${(1 - desat).toFixed(3)})`;
      draw();
      const gain = params.mode === 'soft-dim' ? softDimGain(strength) : blackoutGain(strength);
      ctx.filter = 'none';
      ctx.globalAlpha = 1 - Math.pow(gain, 1 / 2.4);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, cw, ch);
      this.wasDamping = false;
    } else {
      draw();
      this.wasDamping = false;
    }
    ctx.restore();
    this.hasPrevious = true;
    return true;
  }
}

export interface HeatmapOverlayOptions {
  /** Maximum overlay opacity (default 0.6). */
  opacity?: number;
  /** Values below this are skipped (default 8). */
  threshold?: number;
  /** Draw thin tile grid lines (default false). */
  gridLines?: boolean;
}

/** Maps a 0..1 heat value to a yellow → orange → red ramp. */
export function heatColor(value: number): [number, number, number] {
  const v = unit(value);
  if (v < 0.5) return [255, Math.round(230 - 90 * (v / 0.5)), Math.round(80 * (1 - v / 0.5))];
  return [Math.round(255 - 35 * ((v - 0.5) / 0.5)), Math.round(140 - 120 * ((v - 0.5) / 0.5)), 30];
}

/** Draws the 48×27 spatial hazard heatmap over a `width × height` region (does not clear). */
export function drawHeatmapOverlay(
  ctx: Ctx2D,
  heatmap: ArrayLike<number>,
  gridW: number,
  gridH: number,
  width: number,
  height: number,
  options: HeatmapOverlayOptions = {},
): void {
  const opacity = options.opacity ?? 0.6;
  const threshold = options.threshold ?? 8;
  const tileW = width / gridW;
  const tileH = height / gridH;
  ctx.save();
  for (let y = 0; y < gridH; y += 1) {
    for (let x = 0; x < gridW; x += 1) {
      const value = heatmap[y * gridW + x];
      if (!(value >= threshold)) continue;
      const [r, g, b] = heatColor(value / 255);
      ctx.fillStyle = `rgba(${r},${g},${b},${((value / 255) * opacity).toFixed(3)})`;
      const x0 = Math.floor(x * tileW);
      const y0 = Math.floor(y * tileH);
      ctx.fillRect(x0, y0, Math.ceil((x + 1) * tileW) - x0, Math.ceil((y + 1) * tileH) - y0);
    }
  }
  if (options.gridLines) {
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 1; x < gridW; x += 1) {
      ctx.moveTo(Math.round(x * tileW) + 0.5, 0);
      ctx.lineTo(Math.round(x * tileW) + 0.5, height);
    }
    for (let y = 1; y < gridH; y += 1) {
      ctx.moveTo(0, Math.round(y * tileH) + 0.5);
      ctx.lineTo(width, Math.round(y * tileH) + 0.5);
    }
    ctx.stroke();
  }
  ctx.restore();
}
