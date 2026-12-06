import type { AudioSyncStatus } from './types.js';

/** Maximum audio delay (s); comfortably above the 650 ms lookahead ceiling. */
export const MAX_AUDIO_DELAY_SEC = 0.95;
/** `setTargetAtTime` time constant for delay changes (s). */
export const AUDIO_DELAY_TIME_CONSTANT = 0.02;

interface MediaGraph {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  delay: DelayNode;
  users: number;
}

/**
 * One audio graph per media element, for the element's lifetime. Once
 * `createMediaElementSource` has been called the element's audio can only ever flow
 * through that node (a second call throws), so graphs are reused and never torn down.
 */
const graphs = new WeakMap<HTMLMediaElement, MediaGraph>();

/** Test/diagnostic hook: whether an element already has a SafeView audio graph. */
export function hasAudioGraph(media: HTMLMediaElement): boolean {
  return graphs.has(media);
}

export interface AudioDelaySyncOptions {
  /** Factory for the AudioContext (defaults to `new AudioContext({ latencyHint: 'interactive' })`). */
  createContext?: () => AudioContext;
  /** Initial delay in ms (default 0). */
  delayMs?: number;
  /**
   * Allow binding cross-origin media without CORS. Chrome then outputs silence, so the
   * default refuses (status `'unavailable'`) to avoid muting the page.
   */
  allowCrossOrigin?: boolean;
  onStatusChange?: (status: AudioSyncStatus, detail?: string) => void;
}

/** True when the media's audio would be zeroed by Web Audio CORS restrictions. */
export function isCorsRestrictedMedia(media: HTMLMediaElement): boolean {
  const src = media.currentSrc || media.src;
  if (!src || typeof location === 'undefined') return false;
  let url: URL;
  try {
    url = new URL(src, location.href);
  } catch {
    return false;
  }
  if (url.protocol === 'blob:' || url.protocol === 'data:' || url.protocol === 'mediastream:') return false;
  if (url.origin === location.origin) return false;
  return media.crossOrigin === null || media.crossOrigin === undefined;
}

/**
 * Delays a media element's audio by the same wall-clock lookahead as the video so lip
 * sync is preserved. Multiple instances on one element share a single graph.
 */
export class AudioDelaySync {
  readonly media: HTMLMediaElement;
  private graph: MediaGraph | null = null;
  private pendingCtx: AudioContext | null = null;
  private statusValue: AudioSyncStatus = 'unavailable';
  private detailValue: string | undefined;
  private delayMsValue = 0;
  private bypassed = false;
  private corsBlocked = false;
  private disposed = false;
  private readonly options: AudioDelaySyncOptions;
  private readonly onStateChange = () => this.handleContextState();
  private readonly onSourceEvent = () => {
    this.corsBlocked = false;
    this.refreshStatus();
  };

  constructor(media: HTMLMediaElement, options: AudioDelaySyncOptions = {}) {
    this.media = media;
    this.options = options;
    this.delayMsValue = clampDelayMs(options.delayMs ?? 0);
    this.media.addEventListener?.('loadstart', this.onSourceEvent);
    this.media.addEventListener?.('emptied', this.onSourceEvent);
    this.attach();
  }

  get status(): AudioSyncStatus {
    return this.statusValue;
  }

  /** Reason for `'unavailable'`, if any. */
  get detail(): string | undefined {
    return this.detailValue;
  }

  get delayMs(): number {
    return this.delayMsValue;
  }

  get context(): AudioContext | null {
    return this.graph?.ctx ?? this.pendingCtx;
  }

  private attach(): void {
    const existing = graphs.get(this.media);
    if (existing) {
      existing.users += 1;
      this.graph = existing;
      existing.ctx.addEventListener?.('statechange', this.onStateChange);
      this.applyDelay();
      return;
    }

    if (!this.options.allowCrossOrigin && isCorsRestrictedMedia(this.media)) {
      this.setStatus('unavailable', 'cross-origin media without CORS would be muted by Web Audio');
      return;
    }

    let ctx: AudioContext | null = null;
    try {
      const Ctor =
        (globalThis as { AudioContext?: typeof AudioContext }).AudioContext ??
        (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      ctx = this.options.createContext
        ? this.options.createContext()
        : Ctor
          ? new Ctor({ latencyHint: 'interactive' })
          : null;
      if (!ctx) {
        this.setStatus('unavailable', 'Web Audio is not supported');
        return;
      }
      // Defer createMediaElementSource while suspended so autoplay policy never mutes
      // native playback or strands an unbound element if the guard detaches early.
      if (ctx.state !== 'running') {
        this.pendingCtx = ctx;
        ctx.addEventListener?.('statechange', this.onStateChange);
        this.setStatus(ctx.state === 'closed' ? 'unavailable' : 'suspended');
        return;
      }
      this.bindContext(ctx);
    } catch (error) {
      this.closeQuietly(ctx);
      this.setStatus('unavailable', error instanceof Error ? error.message : String(error));
    }
  }

  private bindContext(ctx: AudioContext): void {
    const existing = graphs.get(this.media);
    if (existing) {
      if (existing.ctx !== ctx) this.closeQuietly(ctx);
      existing.users += 1;
      this.graph = existing;
      existing.ctx.addEventListener?.('statechange', this.onStateChange);
      this.applyDelay();
      return;
    }
    if (!this.options.allowCrossOrigin && isCorsRestrictedMedia(this.media)) {
      this.closeQuietly(ctx);
      this.setStatus('unavailable', 'cross-origin media without CORS would be muted by Web Audio');
      return;
    }
    try {
      const source = ctx.createMediaElementSource(this.media);
      const delay = ctx.createDelay(1.0);
      delay.delayTime.value = 0;
      source.connect(delay);
      delay.connect(ctx.destination);
      this.graph = { ctx, source, delay, users: 1 };
      graphs.set(this.media, this.graph);
      ctx.addEventListener?.('statechange', this.onStateChange);
      this.applyDelay();
    } catch (error) {
      // InvalidStateError: the page (or another extension) already owns the element's audio.
      this.closeQuietly(ctx);
      this.setStatus('unavailable', error instanceof Error ? error.message : String(error));
    }
  }

  private handleContextState(): void {
    if (this.disposed) return;
    if (this.pendingCtx && !this.graph) {
      if (this.bypassed) {
        const ctx = this.pendingCtx;
        this.pendingCtx = null;
        ctx.removeEventListener?.('statechange', this.onStateChange);
        this.closeQuietly(ctx);
        this.refreshStatus();
        return;
      }
      if (this.pendingCtx.state === 'running') {
        const ctx = this.pendingCtx;
        this.pendingCtx = null;
        ctx.removeEventListener?.('statechange', this.onStateChange);
        this.bindContext(ctx);
        return;
      }
      if (this.pendingCtx.state === 'closed') {
        const ctx = this.pendingCtx;
        this.pendingCtx = null;
        ctx.removeEventListener?.('statechange', this.onStateChange);
        this.setStatus('unavailable', 'AudioContext closed');
        return;
      }
      this.setStatus('suspended');
      return;
    }
    this.refreshStatus();
  }

  /** Smoothly moves the audio delay to `ms` (clamped to 0..950 ms) and leaves bypass. */
  setDelayMs(ms: number): void {
    if (this.disposed) return;
    this.delayMsValue = clampDelayMs(ms);
    this.bypassed = false;
    this.corsBlocked = false;
    if (!this.graph && !this.pendingCtx) {
      this.attach();
      return;
    }
    this.applyDelay();
  }

  /** Smoothly removes the delay (audio plays in real time). Unbound contexts are closed so resume() cannot bind while bypassed. */
  bypass(): void {
    if (this.disposed) return;
    this.bypassed = true;
    if (this.pendingCtx && !this.graph) {
      const ctx = this.pendingCtx;
      this.pendingCtx = null;
      ctx.removeEventListener?.('statechange', this.onStateChange);
      this.closeQuietly(ctx);
      this.refreshStatus();
      return;
    }
    if (this.graph && this.graph.ctx.state === 'suspended') {
      void this.graph.ctx.resume().catch(() => {});
    }
    this.applyDelay();
  }

  /**
   * Notifies audio sync that the media element switched to a CORS-tainted source.
   * Unbound contexts are closed cleanly; already-bound elements report `'unavailable'`
   * because Web Audio zeroes non-CORS cross-origin media even with zero delay.
   */
  markCorsBlocked(detail = 'cross-origin media without CORS is silenced by Web Audio'): void {
    if (this.disposed) return;
    this.corsBlocked = true;
    this.bypassed = true;
    if (this.pendingCtx && !this.graph) {
      const ctx = this.pendingCtx;
      this.pendingCtx = null;
      ctx.removeEventListener?.('statechange', this.onStateChange);
      this.closeQuietly(ctx);
    }
    this.applyDelay();
    this.setStatus('unavailable', detail);
  }

  /** Resumes a suspended context (call from a user gesture to satisfy autoplay policy). */
  async resume(): Promise<AudioSyncStatus> {
    if (this.disposed || this.bypassed) return this.statusValue;
    const ctx = this.graph?.ctx ?? this.pendingCtx;
    if (ctx && ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        /* still suspended */
      }
    }
    if (this.pendingCtx && !this.graph) {
      this.handleContextState();
    } else {
      this.refreshStatus();
    }
    return this.statusValue;
  }

  /** Releases this instance. Unbound contexts are closed; bound graphs stay bypassed. */
  dispose(): void {
    if (this.disposed) return;
    this.media.removeEventListener?.('loadstart', this.onSourceEvent);
    this.media.removeEventListener?.('emptied', this.onSourceEvent);
    if (this.pendingCtx) {
      const ctx = this.pendingCtx;
      this.pendingCtx = null;
      ctx.removeEventListener?.('statechange', this.onStateChange);
      this.closeQuietly(ctx);
    }
    const graph = this.graph;
    if (graph) {
      this.bypassed = true;
      if (graph.ctx.state === 'suspended') {
        void graph.ctx.resume().catch(() => {});
      }
      this.applyDelay();
      graph.ctx.removeEventListener?.('statechange', this.onStateChange);
      graph.users = Math.max(0, graph.users - 1);
    }
    this.disposed = true;
    this.graph = null;
  }

  private closeQuietly(ctx: AudioContext | null): void {
    if (!ctx) return;
    try {
      void ctx.close();
    } catch {
      /* ignore */
    }
  }

  private applyDelay(): void {
    const graph = this.graph;
    if (!graph) {
      this.refreshStatus();
      return;
    }
    const seconds = this.bypassed ? 0 : this.delayMsValue / 1000;
    const param = graph.delay.delayTime;
    try {
      const now = graph.ctx.currentTime;
      param.setTargetAtTime(seconds, now, AUDIO_DELAY_TIME_CONSTANT);
    } catch {
      param.value = seconds;
    }
    this.refreshStatus();
  }

  private refreshStatus(): void {
    if (this.corsBlocked || (!this.options.allowCrossOrigin && isCorsRestrictedMedia(this.media))) {
      this.setStatus(
        'unavailable',
        this.graph
          ? 'cross-origin media without CORS is silenced by a previously bound Web Audio graph'
          : 'cross-origin media without CORS would be muted by Web Audio',
      );
      return;
    }
    const graph = this.graph;
    if (!graph) {
      if (this.pendingCtx) {
        if (this.pendingCtx.state === 'closed') this.setStatus('unavailable', 'AudioContext closed');
        else this.setStatus('suspended');
      } else if (this.bypassed) {
        this.setStatus('bypassed');
      }
      return;
    }
    if (this.bypassed) this.setStatus('bypassed');
    else if (graph.ctx.state === 'running') this.setStatus('synced');
    else if (graph.ctx.state === 'closed') this.setStatus('unavailable', 'AudioContext closed');
    else this.setStatus('suspended');
  }

  private setStatus(status: AudioSyncStatus, detail?: string): void {
    const changed = status !== this.statusValue || detail !== this.detailValue;
    this.statusValue = status;
    this.detailValue = detail;
    if (changed) this.options.onStatusChange?.(status, detail);
  }
}

function clampDelayMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.min(Math.max(ms, 0), MAX_AUDIO_DELAY_SEC * 1000);
}
