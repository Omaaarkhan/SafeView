import { HAZARD_EXTENDED, HAZARD_LUMINANCE, HAZARD_SATURATED_RED, METRICS_LEN } from './constants.js';
import type { FrameMetrics, HazardKind, HazardKindName, HazardLevel, Preset } from './types.js';

/** The 13 functions (plus `memory`) exported by `safeview-core.wasm`. */
export interface SafeViewCoreExports {
  readonly memory: WebAssembly.Memory;
  safeview_grid_w(): number;
  safeview_grid_h(): number;
  safeview_reset(preset: number): void;
  safeview_set_preset(preset: number): void;
  safeview_set_lookahead_ms(ms: number): void;
  safeview_flush_cut(): void;
  safeview_input_ptr(): number;
  safeview_input_len(): number;
  safeview_analyze_frame(timestampMs: number): number;
  safeview_metrics_ptr(): number;
  safeview_metrics_len(): number;
  safeview_heatmap_ptr(): number;
  safeview_heatmap_len(): number;
}

const REQUIRED_EXPORTS = [
  'safeview_grid_w',
  'safeview_grid_h',
  'safeview_reset',
  'safeview_set_preset',
  'safeview_set_lookahead_ms',
  'safeview_flush_cut',
  'safeview_input_ptr',
  'safeview_input_len',
  'safeview_analyze_frame',
  'safeview_metrics_ptr',
  'safeview_metrics_len',
  'safeview_heatmap_ptr',
  'safeview_heatmap_len',
] as const;

export interface AnalyzeResult {
  /** Decoded metrics (a fresh object you may keep). */
  metrics: FrameMetrics;
  /**
   * Zero-copy 48×27 heatmap view into WASM memory. It is overwritten by the next
   * core call; use `heatmap.slice()` to keep it.
   */
  heatmap: Uint8Array;
}

export interface LoadSafeViewCoreOptions {
  /** Raw module bytes (Node, Vitest, or a bundler `?arraybuffer` import). */
  bytes?: ArrayBuffer | ArrayBufferView;
  /** Explicit URL, e.g. `chrome.runtime.getURL('safeview-core.wasm')` or a Vite `?url` import. */
  url?: string | URL;
  /** A pre-compiled module (e.g. shared across workers). */
  module?: WebAssembly.Module;
  /** Custom fetch implementation (defaults to `globalThis.fetch`). */
  fetch?: (input: string | URL) => Promise<Response>;
  /** Initial preset (default `'standard'`). */
  preset?: Preset;
}

/** Default asset location, resolved relative to this module (works from `src/` and `dist/`). */
export function defaultWasmUrl(): URL {
  return new URL('../assets/safeview-core.wasm', import.meta.url);
}

export function presetToAbi(preset: Preset): number {
  return preset === 'strict' ? 1 : 0;
}

export function presetFromAbi(value: number): Preset {
  return value === 1 ? 'strict' : 'standard';
}

/** Decodes a hazard-kind bitmask into names. */
export function hazardKindNames(kind: HazardKind): HazardKindName[] {
  const names: HazardKindName[] = [];
  if (kind & HAZARD_LUMINANCE) names.push('luminance');
  if (kind & HAZARD_SATURATED_RED) names.push('saturated-red');
  if (kind & HAZARD_EXTENDED) names.push('extended');
  return names;
}

export function hazardLevelName(level: HazardLevel): 'safe' | 'caution' | 'hazard' {
  return level === 2 ? 'hazard' : level === 1 ? 'caution' : 'safe';
}

/** Decodes the 16-float ABI array in `Metrics::to_abi_array()` order. */
export function decodeMetrics(abi: ArrayLike<number>): FrameMetrics {
  return {
    meanLuma: abi[0],
    maxLumaDelta: abi[1],
    lumFlashes1s: abi[2],
    redFlashes1s: abi[3],
    coherentLumArea: abi[4],
    coherentRedArea: abi[5],
    riskScore: abi[6],
    hazardLevel: (abi[7] | 0) as HazardLevel,
    hazardKind: abi[8] | 0,
    dampingStrength: abi[9],
    redDesatStrength: abi[10],
    dimFactor: abi[11],
    maxLumaSlew: abi[12],
    totalFlashesDetected: abi[13],
    totalHazardsMitigated: abi[14],
    frameCount: abi[15],
  };
}

/** Safe defaults (`Metrics::SAFE`). */
export function safeMetrics(): FrameMetrics {
  return decodeMetrics([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0]);
}

/**
 * Thin, allocation-light wrapper over one `safeview-core.wasm` instance. Each instance
 * owns independent analyzer state; calls are synchronous and single-threaded.
 */
export class SafeViewCore {
  readonly exports: SafeViewCoreExports;
  readonly gridWidth: number;
  readonly gridHeight: number;
  readonly inputBytes: number;
  readonly heatmapLength: number;
  readonly metricsLength: number;

  private presetValue: Preset = 'standard';
  private lookaheadValue = 0;
  private buffer: ArrayBuffer | null = null;
  private inputView!: Uint8Array;
  private metricsView!: Float32Array;
  private heatmapView!: Uint8Array;

  constructor(instance: WebAssembly.Instance) {
    const exports = instance.exports as unknown as SafeViewCoreExports;
    for (const name of REQUIRED_EXPORTS) {
      if (typeof exports[name] !== 'function') {
        throw new TypeError(`safeview-core.wasm is missing export "${name}"`);
      }
    }
    if (!(exports.memory instanceof WebAssembly.Memory)) {
      throw new TypeError('safeview-core.wasm does not export its memory');
    }
    this.exports = exports;
    this.gridWidth = exports.safeview_grid_w() >>> 0;
    this.gridHeight = exports.safeview_grid_h() >>> 0;
    this.inputBytes = exports.safeview_input_len() >>> 0;
    this.heatmapLength = exports.safeview_heatmap_len() >>> 0;
    this.metricsLength = exports.safeview_metrics_len() >>> 0;
    if (this.metricsLength !== METRICS_LEN) {
      throw new TypeError(`Unexpected metrics length ${this.metricsLength}`);
    }
    if (this.inputBytes !== this.gridWidth * this.gridHeight * 4) {
      throw new TypeError('Unexpected input buffer length');
    }
    this.refreshViews();
  }

  get preset(): Preset {
    return this.presetValue;
  }

  get lookaheadMs(): number {
    return this.lookaheadValue;
  }

  /** Re-creates typed-array views if `memory.buffer` was replaced (growth detaches it). */
  private refreshViews(): void {
    const buffer = this.exports.memory.buffer;
    if (buffer === this.buffer) return;
    this.buffer = buffer;
    // Unsigned coercion: wasm32 pointers are u32, but JS sees i32 return values.
    const inputPtr = this.exports.safeview_input_ptr() >>> 0;
    const metricsPtr = this.exports.safeview_metrics_ptr() >>> 0;
    const heatmapPtr = this.exports.safeview_heatmap_ptr() >>> 0;
    this.inputView = new Uint8Array(buffer, inputPtr, this.inputBytes);
    this.metricsView = new Float32Array(buffer, metricsPtr, this.metricsLength);
    this.heatmapView = new Uint8Array(buffer, heatmapPtr, this.heatmapLength);
  }

  /** Zero-copy view of the RGBA input buffer (write a frame here, then call `analyzeInput`). */
  input(): Uint8Array {
    this.refreshViews();
    return this.inputView;
  }

  /** Zero-copy view of the 16 metric floats. */
  metricsAbi(): Float32Array {
    this.refreshViews();
    return this.metricsView;
  }

  /** Zero-copy view of the heatmap (valid until the next core call). */
  heatmap(): Uint8Array {
    this.refreshViews();
    return this.heatmapView;
  }

  metrics(): FrameMetrics {
    return decodeMetrics(this.metricsAbi());
  }

  /** Resets all analyzer state (including session counters). */
  reset(preset: Preset = this.presetValue): void {
    this.presetValue = preset;
    this.exports.safeview_reset(presetToAbi(preset));
    // `reset` re-creates the analyzer with no lookahead; restore it.
    this.exports.safeview_set_lookahead_ms(this.lookaheadValue);
  }

  /** Switches thresholds. Changing the preset implies a flush cut (counters preserved). */
  setPreset(preset: Preset): void {
    this.presetValue = preset;
    this.exports.safeview_set_preset(presetToAbi(preset));
  }

  /** Sets the analyzer's risk-projection horizon (clamped by the core to 0..5000 ms). */
  setLookaheadMs(ms: number): void {
    if (!Number.isFinite(ms)) return;
    this.lookaheadValue = Math.min(Math.max(ms, 0), 5000);
    this.exports.safeview_set_lookahead_ms(this.lookaheadValue);
  }

  /** Starts a new timebase (seek, source change); session counters are preserved. */
  flushCut(): void {
    this.exports.safeview_flush_cut();
  }

  /**
   * Analyses one 48×27 RGBA frame at `timestampMs` (elapsed playback/wall-clock time).
   * Non-increasing or non-finite timestamps leave state unchanged.
   */
  analyzeFrame(rgba: ArrayLike<number> & { length: number }, timestampMs: number): AnalyzeResult {
    if (rgba.length !== this.inputBytes) {
      throw new RangeError(`analyzeFrame expects ${this.inputBytes} bytes, got ${rgba.length}`);
    }
    this.input().set(rgba);
    return this.analyzeInput(timestampMs);
  }

  /** Analyses whatever is currently in `input()`. */
  analyzeInput(timestampMs: number): AnalyzeResult {
    this.exports.safeview_analyze_frame(timestampMs);
    return { metrics: this.metrics(), heatmap: this.heatmap() };
  }
}

function toBytes(source: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
}

async function readFileUrl(url: URL): Promise<Uint8Array> {
  // Hidden from bundlers: only reached in Node/Vitest when the default asset URL is file:.
  const specifier = 'node:fs/promises';
  const fs = (await import(/* @vite-ignore */ specifier)) as {
    readFile(path: URL): Promise<Uint8Array>;
  };
  return fs.readFile(url);
}

async function instantiateFromUrl(
  url: URL,
  fetchImpl: ((input: string | URL) => Promise<Response>) | undefined,
): Promise<WebAssembly.Instance> {
  if (url.protocol === 'file:' && !fetchImpl) {
    const bytes = await readFileUrl(url);
    return (await WebAssembly.instantiate(bytes as BufferSource, {})).instance;
  }
  const doFetch = fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (!doFetch) throw new Error('No fetch implementation available to load safeview-core.wasm');
  const response = await doFetch(url.href);
  if (!response.ok) {
    throw new Error(`Failed to load safeview-core.wasm (${response.status} ${response.statusText})`);
  }
  if (typeof WebAssembly.instantiateStreaming === 'function') {
    try {
      // Streaming requires `application/wasm`; fall back to bytes otherwise.
      const streamed = await WebAssembly.instantiateStreaming(response.clone(), {});
      return streamed.instance;
    } catch {
      /* fall through */
    }
  }
  const bytes = await response.arrayBuffer();
  return (await WebAssembly.instantiate(bytes, {})).instance;
}

/**
 * Loads and instantiates `safeview-core.wasm`.
 *
 * Resolution order: `module` → `bytes` → `url` → the package's default asset URL
 * (`new URL('../assets/safeview-core.wasm', import.meta.url)`, which Vite rewrites).
 */
export async function loadSafeViewCore(options: LoadSafeViewCoreOptions = {}): Promise<SafeViewCore> {
  let instance: WebAssembly.Instance;
  if (options.module) {
    instance = await WebAssembly.instantiate(options.module, {});
  } else if (options.bytes) {
    const result = await WebAssembly.instantiate(toBytes(options.bytes) as BufferSource, {});
    instance = result.instance;
  } else {
    const base = typeof location !== 'undefined' ? location.href : undefined;
    const url = options.url ? new URL(String(options.url), base) : defaultWasmUrl();
    instance = await instantiateFromUrl(url, options.fetch);
  }
  const core = new SafeViewCore(instance);
  if (options.preset && options.preset !== 'standard') core.reset(options.preset);
  return core;
}
