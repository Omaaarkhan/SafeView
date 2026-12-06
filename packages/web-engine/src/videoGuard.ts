import { AudioDelaySync, type AudioDelaySyncOptions } from './audioSync.js';
import {
  DEFAULT_LOOKAHEAD_MS,
  MAX_QUEUED_FRAMES,
  TILES,
  clampLookaheadMs,
  maxLumaSlew,
} from './constants.js';
import { GridSampler, isSecurityError } from './gridSampler.js';
import { LookaheadQueue } from './lookahead.js';
import {
  SafeViewRenderer,
  sourceDimensions,
  type RenderSource,
  type SafeViewRendererOptions,
} from './renderer.js';
import type {
  AudioSyncStatus,
  FrameMetrics,
  GuardStatus,
  GuardTelemetry,
  HazardLevel,
  MitigationMode,
  Preset,
} from './types.js';
import { loadSafeViewCore, type LoadSafeViewCoreOptions, type SafeViewCore } from './wasm.js';

/** A captured, delayed frame. `close()` is idempotent. */
export interface CapturedFrame {
  readonly image: RenderSource;
  close(): void;
}

export interface VideoGuardOptions {
  /** A dedicated core instance (one per guard: analyzer state is per stream). */
  core: SafeViewCore;
  /** Output canvas (created when omitted; the caller positions it over the video). */
  canvas?: HTMLCanvasElement | OffscreenCanvas;
  enabled?: boolean;
  mode?: MitigationMode;
  preset?: Preset;
  /** Delay in ms, clamped 200..650 (default 400). */
  lookaheadMs?: number;
  /** Delay this element's audio by the lookahead (defaults to the guarded video). `null` disables audio sync. */
  audioMedia?: HTMLMediaElement | null;
  audioOptions?: Omit<AudioDelaySyncOptions, 'delayMs' | 'onStatusChange'>;
  /** Extra audio delay (ms) to compensate output-latency differences (default 0). */
  audioOffsetMs?: number;
  /** Telemetry throttle interval (default 100 ms ≈ 10 Hz). */
  telemetryIntervalMs?: number;
  onTelemetry?: (telemetry: GuardTelemetry) => void;
  /** Run the internal render loop (default true). Set false to drive `renderTick()` yourself. */
  autoRender?: boolean;
  renderer?: SafeViewRendererOptions;
  /** Frame capture strategy (default `'auto'`: VideoFrame when available, else canvas snapshots). */
  capture?: 'auto' | 'videoframe' | 'snapshot';
  /** Max width of canvas snapshots in the fallback capture path (default 1280). */
  maxSnapshotWidth?: number;
  /** Clock (default `performance.now`). */
  now?: () => number;
}

export interface CreateVideoGuardOptions extends Omit<VideoGuardOptions, 'core'> {
  core?: SafeViewCore;
  coreOptions?: LoadSafeViewCoreOptions;
}

interface VideoFrameCallbackMetadata {
  mediaTime: number;
  presentedFrames: number;
  expectedDisplayTime: number;
}

type VideoWithRvfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, metadata: VideoFrameCallbackMetadata) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

/** Consecutive all-black readbacks of an EME-protected video before reporting DRM. */
const DRM_BLANK_FRAMES = 30;

class SnapshotPool {
  private free: AnyCanvas[] = [];
  private width = 0;
  private height = 0;

  acquire(width: number, height: number): AnyCanvas {
    if (width !== this.width || height !== this.height) {
      this.free = [];
      this.width = width;
      this.height = height;
    }
    const canvas = this.free.pop();
    if (canvas) return canvas;
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
    const element = document.createElement('canvas');
    element.width = width;
    element.height = height;
    return element;
  }

  release(canvas: AnyCanvas): void {
    if (canvas.width === this.width && canvas.height === this.height && this.free.length < MAX_QUEUED_FRAMES) {
      this.free.push(canvas);
    }
  }

  clear(): void {
    this.free = [];
  }
}

function defaultNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Real-time photosensitivity guard. The leading edge of the stream is analysed in WASM;
 * frames are held in a `LookaheadQueue` and rendered `lookaheadMs` later with a mitigation
 * envelope planned from the future window, while the audio is delayed to match.
 *
 * Attach to a `<video>` (`VideoGuard.create(video, …)`), or pass `null` and feed any
 * `CanvasImageSource` with `pushFrame(source, wallClockMs)` (Studio playground).
 */
export class VideoGuard {
  readonly video: HTMLVideoElement | null;
  readonly canvas: AnyCanvas;
  readonly core: SafeViewCore;
  readonly renderer: SafeViewRenderer;

  private readonly queue: LookaheadQueue<CapturedFrame>;
  private sampler: GridSampler;
  private readonly pool = new SnapshotPool();
  private readonly options: VideoGuardOptions;
  private readonly now: () => number;
  private audio: AudioDelaySync | null = null;
  private audioStatus: AudioSyncStatus = 'unavailable';

  private enabled: boolean;
  private mode: MitigationMode;
  private preset: Preset;
  private lookaheadMs: number;
  private statusValue: GuardStatus = 'idle';
  private message: string | undefined;
  private disposed = false;

  private rvfcHandle: number | null = null;
  private rafHandle: number | null = null;
  private renderHandle: number | null = null;
  private lastMediaTime = -1;
  private lastCaptureMs = -Infinity;
  private captureMode: 'videoframe' | 'snapshot';
  private videoFrameFailures = 0;
  private blankFrames = 0;
  private sawReadableFrame = false;
  private sourceResetAudio = false;
  private skippedFrames = 0;
  private analysisFps = 0;

  private lastMetrics: FrameMetrics | null = null;
  private lastMediaTimeSec: number | null = null;
  private readonly heatmapCopy = new Uint8Array(TILES);
  private displayed = { dampingStrength: 0, redDesatStrength: 0 };
  private lastTelemetryMs = -Infinity;
  private lastEmitted: { status: GuardStatus; level: number; kind: number; audio: AudioSyncStatus } | null = null;

  private readonly listeners: Array<[string, EventListener]> = [];

  /** Loads a dedicated core (unless given) and attaches to `video` (or `null` for manual feeding). */
  static async create(video: HTMLVideoElement | null, options: CreateVideoGuardOptions = {}): Promise<VideoGuard> {
    const core = options.core ?? (await loadSafeViewCore(options.coreOptions));
    return new VideoGuard(video, { ...options, core });
  }

  constructor(video: HTMLVideoElement | null, options: VideoGuardOptions) {
    this.video = video;
    this.options = options;
    this.core = options.core;
    this.now = options.now ?? defaultNow;
    this.enabled = options.enabled ?? true;
    this.mode = options.mode ?? 'smart-damp';
    this.preset = options.preset ?? 'standard';
    this.lookaheadMs = clampLookaheadMs(options.lookaheadMs ?? DEFAULT_LOOKAHEAD_MS);
    this.captureMode =
      options.capture === 'snapshot' || (options.capture !== 'videoframe' && typeof VideoFrame === 'undefined')
        ? 'snapshot'
        : 'videoframe';

    let canvas = options.canvas ?? createOutputCanvas();
    const rendererOpts: SafeViewRendererOptions = {
      ...options.renderer,
      onContextLost: () => {
        options.renderer?.onContextLost?.();
        this.emit(true);
      },
      onContextRestored: () => {
        options.renderer?.onContextRestored?.();
        this.flushCut();
      },
    };
    let renderer = new SafeViewRenderer(canvas, rendererOpts);
    // If WebGL2 failed after locking an internally created canvas, retry 2D on a fresh canvas.
    if (renderer.backend === 'none' && !options.canvas && options.renderer?.preferWebGL !== false) {
      renderer.dispose();
      canvas = createOutputCanvas();
      renderer = new SafeViewRenderer(canvas, { ...rendererOpts, preferWebGL: false });
    }
    this.canvas = canvas;
    this.renderer = renderer;
    this.queue = new LookaheadQueue<CapturedFrame>({ lookaheadMs: this.lookaheadMs });
    this.sampler = new GridSampler(this.core.gridWidth, this.core.gridHeight);

    this.core.reset(this.preset);
    this.core.setLookaheadMs(this.lookaheadMs);

    if (video) this.bindVideoEvents(video);
    if (this.enabled) this.start();
    else this.setStatus('disabled');
    this.emit(true);
  }

  // ------------------------------------------------------------------ public API

  get status(): GuardStatus {
    return this.statusValue;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** Copy of the latest leading-edge heatmap (48×27, 0..255). */
  get heatmap(): Uint8Array {
    return this.heatmapCopy;
  }

  get metrics(): FrameMetrics | null {
    return this.lastMetrics;
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed || enabled === this.enabled) return;
    this.enabled = enabled;
    if (enabled) {
      this.start();
    } else {
      this.stopLoops();
      this.resetPipeline();
      this.renderer.clear();
      this.audio?.bypass();
      this.setStatus('disabled');
    }
  }

  setMode(mode: MitigationMode): void {
    this.mode = mode;
    this.emit(true);
  }

  setPreset(preset: Preset): void {
    if (preset === this.preset) return;
    this.preset = preset;
    this.core.setPreset(preset);
    this.emit(true);
  }

  setLookaheadMs(ms: number): void {
    this.lookaheadMs = clampLookaheadMs(ms);
    this.queue.setLookaheadMs(this.lookaheadMs);
    this.core.setLookaheadMs(this.lookaheadMs);
    if (this.enabled && this.audio && this.statusIsRunning()) this.audio.setDelayMs(this.audioDelayMs());
    this.emit(true);
  }

  /** Resumes audio after a user gesture (autoplay policy). */
  async resumeAudio(): Promise<AudioSyncStatus> {
    if (!this.audio) return this.audioStatus;
    return this.audio.resume();
  }

  /** Discards buffered frames and temporal state (seek, source change, cut). */
  flushCut(): void {
    this.resetPipeline();
    this.emit(true);
  }

  /**
   * Manual feeding (Studio / tests): analyses `source` at `wallClockMs` and buffers a copy.
   * Returns false if the frame was rejected (disabled, blocked, throttled or unreadable).
   */
  pushFrame(source: RenderSource, wallClockMs: number = this.now(), mediaTimeSec?: number): boolean {
    return this.capture(source, wallClockMs, mediaTimeSec ?? null);
  }

  /** Renders the newest ready frame (call once per display frame when `autoRender` is false). */
  renderTick(nowMs: number = this.now()): boolean {
    if (this.disposed || !this.enabled || this.isBlocked()) return false;
    let rendered = false;
    this.queue.consumeReady((ready, isLast) => {
      this.displayed = { dampingStrength: ready.dampingStrength, redDesatStrength: ready.redDesatStrength };
      if (!isLast) {
        this.skippedFrames += 1;
        return;
      }
      try {
        rendered = this.renderer.render(ready.frame.image, {
          mode: this.mode,
          dampingStrength: ready.dampingStrength,
          redDesatStrength: ready.redDesatStrength,
        });
      } catch (error) {
        if (isSecurityError(error)) this.block('cors-blocked', 'Video frames are cross-origin (tainted)');
        else this.fail(error);
      }
    }, nowMs);
    this.emit(false);
    return rendered;
  }

  getTelemetry(): GuardTelemetry {
    const metrics = this.lastMetrics;
    return {
      status: this.statusValue,
      enabled: this.enabled,
      mode: this.mode,
      preset: this.preset,
      lookaheadMs: this.lookaheadMs,
      audio: this.audio ? this.audio.status : this.audioStatus,
      renderer: this.renderer.backend,
      metrics,
      hazardLevel: (metrics?.hazardLevel ?? 0) as HazardLevel,
      hazardKind: metrics?.hazardKind ?? 0,
      dampingStrength: this.displayed.dampingStrength,
      redDesatStrength: this.displayed.redDesatStrength,
      maxLumaSlew: maxLumaSlew(this.displayed.dampingStrength),
      dimFactor: 1 - this.displayed.dampingStrength,
      queueDepth: this.queue.size,
      droppedFrames: this.queue.droppedFrames + this.skippedFrames,
      analysisFps: Math.round(this.analysisFps * 10) / 10,
      mediaTimeSec: this.lastMediaTimeSec,
      timestampMs: this.now(),
      ...(this.message ? { message: this.message } : {}),
    };
  }

  /** Releases every VideoFrame, listener, GPU resource and the audio delay. */
  dispose(): void {
    if (this.disposed) return;
    this.stopLoops();
    for (const [type, listener] of this.listeners) this.video?.removeEventListener(type, listener);
    this.listeners.length = 0;
    this.queue.dispose();
    this.pool.clear();
    this.renderer.dispose();
    this.audio?.dispose();
    this.audio = null;
    this.audioStatus = 'bypassed';
    this.setStatus('disposed');
    this.disposed = true;
  }

  // ------------------------------------------------------------------ lifecycle

  private start(): void {
    if (this.renderer.backend === 'none') {
      this.fail(new Error('Renderer unavailable (neither WebGL2 nor 2D canvas context could be created)'));
      return;
    }
    this.renewSamplerIfTainted();
    this.resetPipeline();
    this.message = undefined;
    if (this.video) {
      this.setStatus(this.video.paused ? 'paused' : this.lastMetrics ? 'active' : 'idle');
      this.scheduleCapture();
    } else {
      this.setStatus('idle');
    }
    if (this.audio) this.audio.setDelayMs(this.audioDelayMs());
    if (this.options.autoRender !== false) this.scheduleRender();
  }

  private stopLoops(): void {
    const video = this.video as VideoWithRvfc | null;
    if (this.rvfcHandle !== null && video?.cancelVideoFrameCallback) video.cancelVideoFrameCallback(this.rvfcHandle);
    if (this.rafHandle !== null) cancelFrame(this.rafHandle);
    if (this.renderHandle !== null) cancelFrame(this.renderHandle);
    this.rvfcHandle = this.rafHandle = this.renderHandle = null;
  }

  private resetPipeline(): void {
    this.queue.flushCut();
    this.core.flushCut();
    this.renderer.flushCut();
    this.displayed = { dampingStrength: 0, redDesatStrength: 0 };
    this.lastCaptureMs = -Infinity;
    this.lastMediaTime = -1;
    this.blankFrames = 0;
  }

  private scheduleCapture(): void {
    const video = this.video as VideoWithRvfc | null;
    if (!video || this.disposed || !this.enabled || this.isBlocked()) return;
    if (this.rvfcHandle !== null || this.rafHandle !== null) return;
    if (typeof video.requestVideoFrameCallback === 'function') {
      this.rvfcHandle = video.requestVideoFrameCallback((now, metadata) => {
        this.rvfcHandle = null;
        this.capture(video, now, metadata.mediaTime);
        this.scheduleCapture();
      });
    } else {
      this.rafHandle = requestFrame((now) => {
        this.rafHandle = null;
        // Without rVFC, a changed currentTime marks a newly presented frame.
        if (video.currentTime !== this.lastMediaTime && video.readyState >= 2) {
          this.lastMediaTime = video.currentTime;
          this.capture(video, now, video.currentTime);
        }
        this.scheduleCapture();
      });
    }
  }

  private scheduleRender(): void {
    if (this.disposed || !this.enabled || this.isBlocked() || this.renderHandle !== null) return;
    this.renderHandle = requestFrame((now) => {
      this.renderHandle = null;
      this.renderTick(now);
      this.scheduleRender();
    });
  }

  private bindVideoEvents(video: HTMLVideoElement): void {
    const on = (type: string, listener: () => void): void => {
      const wrapped = listener as EventListener;
      video.addEventListener(type, wrapped);
      this.listeners.push([type, wrapped]);
    };
    on('seeking', () => this.flushCut());
    on('seeked', () => {
      this.flushCut();
      this.scheduleCapture();
    });
    on('pause', () => {
      if (this.statusIsRunning()) this.setStatus('paused');
    });
    on('ended', () => {
      if (this.statusIsRunning()) this.setStatus('paused');
    });
    on('play', () => {
      void this.audio?.resume();
      if (this.statusIsRunning()) this.setStatus('active');
      this.scheduleCapture();
    });
    on('playing', () => {
      if (this.statusIsRunning()) this.setStatus('active');
      this.scheduleCapture();
    });
    // Wall-clock timestamps already reflect the playback rate; just report it.
    on('ratechange', () => this.emit(true));
    const sourceChanged = (): void => {
      this.renewSamplerIfTainted();
      this.resetPipeline();
      this.sawReadableFrame = false;
      this.sourceResetAudio = true;
      this.renderer.clear();
      this.audio?.bypass();
      if (this.isBlocked() && this.enabled && this.renderer.backend !== 'none') {
        this.message = undefined;
        this.setStatus('idle');
      }
      this.scheduleCapture();
      if (this.options.autoRender !== false) this.scheduleRender();
    };
    on('emptied', sourceChanged);
    on('loadedmetadata', () => {
      this.resetPipeline();
      this.scheduleCapture();
    });
  }

  // ------------------------------------------------------------------ capture path

  private capture(source: RenderSource, wallClockMs: number, mediaTimeSec: number | null): boolean {
    if (this.disposed || !this.enabled || this.isBlocked()) return false;
    if (this.video && this.video.readyState < 2) return false;
    // Keep the queue under its hard cap at the configured delay (≈92 fps at 650 ms).
    const minIntervalMs = this.lookaheadMs / (MAX_QUEUED_FRAMES - 4);
    if (wallClockMs - this.lastCaptureMs < minIntervalMs) return false;

    let rgba: Uint8ClampedArray;
    try {
      const sample = this.sampler.sample(source);
      if (!sample) return false;
      rgba = sample.rgba;
      const protectedMedia = !!this.video && (this.video as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys;
      if (protectedMedia && sample.energy === 0 && !this.sawReadableFrame) {
        this.blankFrames += 1;
        if (this.blankFrames >= DRM_BLANK_FRAMES) {
          this.block('drm-blocked', 'Protected (EME) video reads back blank');
        }
        // Do not queue blank frames or bind Web Audio while probing an EME stream:
        // createMediaElementSource is irreversible and CDMs output silence to it.
        return false;
      } else {
        this.blankFrames = 0;
        if (sample.energy > 0) this.sawReadableFrame = true;
      }
    } catch (error) {
      if (isSecurityError(error)) this.block('cors-blocked', 'Video is cross-origin without CORS');
      else this.fail(error);
      return false;
    }

    let frame: CapturedFrame | null;
    try {
      frame = this.captureFrame(source, wallClockMs);
    } catch (error) {
      if (isSecurityError(error)) this.block('cors-blocked', 'Video is cross-origin without CORS');
      else this.fail(error);
      return false;
    }
    if (!frame) return false;

    const { metrics, heatmap } = this.core.analyzeFrame(rgba, wallClockMs);
    if (!this.queue.push(frame, wallClockMs, metrics)) return false;

    const interval = wallClockMs - this.lastCaptureMs;
    if (Number.isFinite(interval) && interval > 0 && interval < 1000) {
      const fps = 1000 / interval;
      this.analysisFps = this.analysisFps === 0 ? fps : this.analysisFps * 0.9 + fps * 0.1;
    }
    this.lastCaptureMs = wallClockMs;
    this.lastMetrics = metrics;
    this.lastMediaTimeSec = mediaTimeSec;
    this.heatmapCopy.set(heatmap);

    if (this.statusValue === 'idle' || (this.statusValue === 'paused' && this.video && !this.video.paused)) {
      this.setStatus('active');
    }
    this.ensureAudio();
    this.emit(false);
    return true;
  }

  private captureFrame(source: RenderSource, wallClockMs: number): CapturedFrame | null {
    if (this.captureMode === 'videoframe') {
      try {
        const vf = new VideoFrame(source as CanvasImageSource, { timestamp: Math.round(wallClockMs * 1000) });
        this.videoFrameFailures = 0;
        let closed = false;
        return {
          image: vf,
          close: () => {
            if (!closed) {
              closed = true;
              vf.close();
            }
          },
        };
      } catch (error) {
        if (isSecurityError(error)) throw error;
        this.videoFrameFailures += 1;
        if (this.videoFrameFailures < 5) return null;
        this.captureMode = 'snapshot';
      }
    }
    const [w, h] = sourceDimensions(source);
    if (!(w > 0 && h > 0)) return null;
    const maxWidth = this.options.maxSnapshotWidth ?? 1280;
    const scale = Math.min(1, maxWidth / w);
    const sw = Math.max(1, Math.round(w * scale));
    const sh = Math.max(1, Math.round(h * scale));
    const canvas = this.pool.acquire(sw, sh);
    const ctx = (canvas as HTMLCanvasElement).getContext('2d') as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!ctx) return null;
    if (typeof ImageData !== 'undefined' && source instanceof ImageData) ctx.putImageData(source, 0, 0);
    else ctx.drawImage(source as CanvasImageSource, 0, 0, sw, sh);
    let closed = false;
    return {
      image: canvas as unknown as RenderSource,
      close: () => {
        if (!closed) {
          closed = true;
          this.pool.release(canvas);
        }
      },
    };
  }

  // ------------------------------------------------------------------ audio, status, telemetry

  private audioDelayMs(): number {
    return this.lookaheadMs + (this.options.audioOffsetMs ?? 0);
  }

  /** Audio is bound lazily, only after a frame read back cleanly (CORS-safe). */
  private ensureAudio(): void {
    if (this.audio) {
      if (
        this.enabled &&
        this.statusIsRunning() &&
        (this.audio.status === 'bypassed' || this.sourceResetAudio)
      ) {
        this.sourceResetAudio = false;
        this.audio.setDelayMs(this.audioDelayMs());
      }
      return;
    }
    this.sourceResetAudio = false;
    const media = this.options.audioMedia === undefined ? this.video : this.options.audioMedia;
    if (!media) return;
    this.audio = new AudioDelaySync(media, {
      ...this.options.audioOptions,
      delayMs: this.audioDelayMs(),
      onStatusChange: (status) => {
        this.audioStatus = status;
        this.emit(true);
      },
    });
    this.audioStatus = this.audio.status;
  }

  /** A canvas that ever drew cross-origin pixels stays tainted forever: start over. */
  private renewSamplerIfTainted(): void {
    if (this.statusValue === 'cors-blocked') {
      this.sampler = new GridSampler(this.core.gridWidth, this.core.gridHeight);
    }
  }

  private isBlocked(): boolean {
    return this.statusValue === 'cors-blocked' || this.statusValue === 'drm-blocked' || this.statusValue === 'error';
  }

  private statusIsRunning(): boolean {
    return this.statusValue === 'active' || this.statusValue === 'paused' || this.statusValue === 'idle';
  }

  private block(status: 'cors-blocked' | 'drm-blocked', message: string): void {
    this.message = message;
    this.stopLoops();
    this.resetPipeline();
    this.renderer.clear();
    if (status === 'cors-blocked') this.audio?.markCorsBlocked(message);
    else this.audio?.bypass();
    this.setStatus(status);
  }

  private fail(error: unknown): void {
    this.message = error instanceof Error ? error.message : String(error);
    this.stopLoops();
    this.resetPipeline();
    this.renderer.clear();
    this.audio?.bypass();
    this.setStatus('error');
  }

  private setStatus(status: GuardStatus): void {
    if (status === this.statusValue) return;
    this.statusValue = status;
    if (status === 'active' || status === 'idle') this.message = undefined;
    this.emit(true);
  }

  private emit(force: boolean): void {
    const callback = this.options.onTelemetry;
    if (!callback) return;
    const now = this.now();
    const level = this.lastMetrics?.hazardLevel ?? 0;
    const kind = this.lastMetrics?.hazardKind ?? 0;
    const audio = this.audio ? this.audio.status : this.audioStatus;
    const last = this.lastEmitted;
    const changed =
      !last || last.status !== this.statusValue || last.level !== level || last.kind !== kind || last.audio !== audio;
    if (!force && !changed && now - this.lastTelemetryMs < (this.options.telemetryIntervalMs ?? 100)) return;
    this.lastTelemetryMs = now;
    this.lastEmitted = { status: this.statusValue, level, kind, audio };
    try {
      callback(this.getTelemetry());
    } catch {
      /* consumer errors must never break playback */
    }
  }
}

function createOutputCanvas(): AnyCanvas {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.dataset.safeview = 'output';
    return canvas;
  }
  return new OffscreenCanvas(1, 1);
}

function requestFrame(callback: (now: number) => void): number {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(callback);
  return setTimeout(() => callback(defaultNow()), 16) as unknown as number;
}

function cancelFrame(handle: number): void {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle);
  else clearTimeout(handle);
}
