import {
  GRID_H,
  GRID_W,
  GridSampler,
  SYNTHETIC_SCENARIOS,
  TILES,
  VideoGuard,
  drawHeatmapOverlay,
  drawSyntheticFrame,
  scenarioTime,
  type FrameMetrics,
  type GuardTelemetry,
  type MitigationMode,
  type Preset,
  type RendererBackend,
  type SafeViewCore,
  type SyntheticScenarioId,
} from '@safeview/web-engine';
import { clampStudioLookahead, flashRate, guardBadge, type Badge } from './format';
import { MarkerAudio } from './markerAudio';

export type PlaybackSpeed = 1 | 2;
export type ProofStatus = 'warming' | 'live' | 'stale' | 'unavailable';

export interface LiveSettings {
  scenario: SyntheticScenarioId;
  speed: PlaybackSpeed;
  playing: boolean;
  mode: MitigationMode;
  preset: Preset;
  lookaheadMs: number;
  heatmap: boolean;
}

export const DEFAULT_LIVE_SETTINGS: LiveSettings = {
  scenario: 'strobe-8hz',
  speed: 1,
  playing: true,
  mode: 'smart-damp',
  preset: 'standard',
  lookaheadMs: 400,
  heatmap: false,
};

export interface StreamReadout {
  /** Flashes counted in the trailing 1 s window. */
  rate: number;
  hazardLevel: number;
  hazardKind: number;
  /** Mean linear luminance, 0..1. */
  meanLuma: number;
}

export interface TelemetrySeries {
  rawLuma: number[];
  outLuma: number[];
  damping: number[];
  rawRate: number[];
  outRate: number[];
}

export interface LiveSnapshot {
  settings: LiveSettings;
  backend: RendererBackend;
  /** Media time (s, within the scenario loop) of the frame currently on screen. */
  displayedMediaSec: number;
  /** Media time (s, within the loop) at the analysis leading edge. */
  liveMediaSec: number;
  raw: StreamReadout;
  guarded: StreamReadout;
  /** Freshness of the closed-loop output measurement. */
  proofStatus: ProofStatus;
  /** Highest rates seen since the scenario / settings last changed. */
  peakRaw: number;
  peakGuarded: number;
  dampingStrength: number;
  redDesatStrength: number;
  badge: Badge;
  telemetry: GuardTelemetry;
  series: TelemetrySeries;
  /** Time-aligned 48×27 tile hazard intensity (0..255) for the displayed frame. */
  heat: Uint8Array;
  audio: boolean;
}

export const SOURCE_WIDTH = 640;
export const SOURCE_HEIGHT = 360;
/** Telemetry strip: 30 samples/s over 8 s. */
export const SERIES_HZ = 30;
export const SERIES_LENGTH = 240;
const HISTORY = 128;
const MAX_STEP_MS = 50;

interface HistoryEntry {
  wallMs: number;
  mediaSec: number;
  rate: number;
  hazardLevel: number;
  hazardKind: number;
  meanLuma: number;
  heat: Uint8Array;
}

const EMPTY_READOUT: StreamReadout = { rate: 0, hazardLevel: 0, hazardKind: 0, meanLuma: 0 };

function readout(metrics: FrameMetrics | null): StreamReadout {
  if (!metrics) return { ...EMPTY_READOUT };
  return {
    rate: flashRate(metrics),
    hazardLevel: metrics.hazardLevel,
    hazardKind: metrics.hazardKind,
    meanLuma: metrics.meanLuma,
  };
}

class Ring {
  readonly data = new Float32Array(SERIES_LENGTH);
  private head = 0;
  private count = 0;

  push(value: number): void {
    this.data[this.head] = value;
    this.head = (this.head + 1) % SERIES_LENGTH;
    this.count = Math.min(this.count + 1, SERIES_LENGTH);
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }

  toArray(): number[] {
    const out = new Array<number>(this.count);
    const start = (this.head - this.count + SERIES_LENGTH) % SERIES_LENGTH;
    for (let i = 0; i < this.count; i += 1) out[i] = this.data[(start + i) % SERIES_LENGTH];
    return out;
  }
}

function canvas2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('2D canvas context unavailable');
  return ctx;
}

export interface LiveEngineOptions {
  /** Visible canvas the guard renders mitigated frames into (WebGL2 when available). */
  outputCanvas: HTMLCanvasElement;
  /** Visible canvas for the raw source, time-aligned to the guarded output. */
  rawCanvas: HTMLCanvasElement;
  /** Core for the guard's leading-edge analysis. */
  guardCore: SafeViewCore;
  /** Independent core that re-analyses the *mitigated output* (closed-loop proof). */
  proofCore: SafeViewCore;
  settings?: Partial<LiveSettings>;
  /** Renderer options forwarded to the guard (tests force the 2D path). */
  preferWebGL?: boolean;
  /** Optional hook invoked immediately after each guarded output frame renders (while WebGL buffer is valid). */
  onOutputRendered?: (outputCanvas: HTMLCanvasElement) => void;
  /** When false, rawCanvas stays cleared black so no raw strobe pixels are ever drawn. Defaults to true. */
  rawVisible?: boolean;
}

/**
 * Drives the Live Split-Screen Guard: renders a synthetic scenario at the live edge, feeds it to
 * a `VideoGuard` (WASM analysis → lookahead queue → GPU mitigation), re-analyses the guarded
 * output with a second `SafeViewCore`, and records telemetry. Runs on a virtual clock that only
 * advances while playing, so pausing freezes both panels without breaking temporal state.
 */
export class LiveEngine {
  readonly guard: VideoGuard;
  readonly proofCore: SafeViewCore;
  private readonly source: HTMLCanvasElement;
  private readonly sourceCtx: CanvasRenderingContext2D;
  private readonly rawCanvas: HTMLCanvasElement;
  private readonly rawCtx: CanvasRenderingContext2D;
  private readonly outputCanvas: HTMLCanvasElement;
  private readonly proofSampler: GridSampler;
  private readonly onOutputRendered?: (outputCanvas: HTMLCanvasElement) => void;
  private rawVisible: boolean;
  private settings: LiveSettings;

  private clockMs = 0;
  private mediaSec = 0;
  private readonly history: HistoryEntry[] = [];
  private historyHead = 0;
  private historyCount = 0;
  private displayed: HistoryEntry | null = null;
  private proofMetrics: FrameMetrics | null = null;
  private proofStatus: ProofStatus = 'warming';
  private lastSeriesMs = -Infinity;
  private peakRaw = 0;
  private peakGuarded = 0;
  private readonly series = {
    rawLuma: new Ring(),
    outLuma: new Ring(),
    damping: new Ring(),
    rawRate: new Ring(),
    outRate: new Ring(),
  };

  private audio: MarkerAudio | null = null;
  private rafHandle: number | null = null;
  private lastFrameTs: number | null = null;
  private disposed = false;

  constructor(options: LiveEngineOptions) {
    this.settings = { ...DEFAULT_LIVE_SETTINGS, ...options.settings };
    this.settings.lookaheadMs = clampStudioLookahead(this.settings.lookaheadMs);
    this.onOutputRendered = options.onOutputRendered;
    this.rawVisible = options.rawVisible ?? true;

    this.source = document.createElement('canvas');
    this.source.width = SOURCE_WIDTH;
    this.source.height = SOURCE_HEIGHT;
    this.sourceCtx = canvas2d(this.source);

    this.rawCanvas = options.rawCanvas;
    this.rawCanvas.width = SOURCE_WIDTH;
    this.rawCanvas.height = SOURCE_HEIGHT;
    this.rawCtx = canvas2d(this.rawCanvas);
    this.rawCtx.fillStyle = '#000';
    this.rawCtx.fillRect(0, 0, SOURCE_WIDTH, SOURCE_HEIGHT);

    this.outputCanvas = options.outputCanvas;
    this.outputCanvas.width = SOURCE_WIDTH;
    this.outputCanvas.height = SOURCE_HEIGHT;

    for (let i = 0; i < HISTORY; i += 1) {
      this.history.push({ wallMs: 0, mediaSec: 0, rate: 0, hazardLevel: 0, hazardKind: 0, meanLuma: 0, heat: new Uint8Array(TILES) });
    }

    this.proofCore = options.proofCore;
    this.proofCore.reset(this.settings.preset);
    this.proofSampler = new GridSampler(GRID_W, GRID_H);

    this.guard = new VideoGuard(null, {
      core: options.guardCore,
      canvas: this.outputCanvas,
      autoRender: false,
      mode: this.settings.mode,
      preset: this.settings.preset,
      lookaheadMs: this.settings.lookaheadMs,
      now: () => this.clockMs,
      renderer: { preferWebGL: options.preferWebGL ?? true },
    });
    this.guard.renderer.clear();
    if (this.guard.renderer.backend === 'none') {
      this.proofStatus = 'unavailable';
    }
  }

  get currentSettings(): LiveSettings {
    return { ...this.settings };
  }

  /** Virtual wall clock (ms of playing time). */
  get clock(): number {
    return this.clockMs;
  }

  /** Unwrapped live-edge media time (s). */
  get liveMediaSec(): number {
    return this.mediaSec;
  }

  get audioEnabled(): boolean {
    return this.audio !== null;
  }

  update(partial: Partial<LiveSettings>): void {
    if (this.disposed) return;
    const prev = this.settings;
    const next: LiveSettings = { ...prev, ...partial };
    next.lookaheadMs = clampStudioLookahead(next.lookaheadMs);
    this.settings = next;
    let resyncAudio = false;

    if (next.scenario !== prev.scenario) {
      this.resetStream();
      resyncAudio = true;
    }
    if (next.mode !== prev.mode) {
      this.guard.setMode(next.mode);
      this.resetPeaks();
    }
    if (next.preset !== prev.preset) {
      this.guard.setPreset(next.preset);
      this.proofCore.setPreset(next.preset);
      this.resetPeaks();
    }
    if (next.lookaheadMs !== prev.lookaheadMs) {
      this.guard.setLookaheadMs(next.lookaheadMs);
      this.audio?.setDelayMs(next.lookaheadMs);
    }
    if (next.speed !== prev.speed) {
      this.resetPeaks();
      resyncAudio = true;
    }
    if (next.playing !== prev.playing) {
      this.lastFrameTs = null;
      resyncAudio = true;
    }
    if (resyncAudio) this.syncAudio();
    if (next.heatmap !== prev.heatmap || next.scenario !== prev.scenario) this.drawRaw();
  }

  /** Restarts the current scenario from t = 0 with fresh temporal state. */
  restart(): void {
    if (this.disposed) return;
    this.resetStream();
    this.syncAudio();
    this.drawRaw();
  }

  /** Controls whether raw pixels may be drawn onto `rawCanvas` (cleared black when false). */
  setRawVisible(visible: boolean): void {
    if (this.rawVisible === visible) return;
    this.rawVisible = visible;
    this.drawRaw();
  }

  private isGuardHealthy(): boolean {
    const status = this.guard.status;
    return (
      status !== 'error' &&
      status !== 'cors-blocked' &&
      status !== 'drm-blocked' &&
      status !== 'disposed' &&
      this.guard.renderer.backend !== 'none' &&
      !this.guard.renderer.isContextLost
    );
  }

  private resetStream(): void {
    this.mediaSec = 0;
    this.guard.flushCut();
    this.guard.renderer.clear();
    this.proofCore.reset(this.settings.preset);
    this.proofMetrics = null;
    this.proofStatus = this.isGuardHealthy() ? 'warming' : 'unavailable';
    this.clearHistory();
    this.clearSeries();
  }

  /** Advances the pipeline by one display frame of `dtMs` (no-op while paused). */
  step(dtMs: number): void {
    if (this.disposed || !this.settings.playing) return;
    const dt = Math.min(Math.max(dtMs, 0), MAX_STEP_MS);
    if (dt <= 0) return;
    this.clockMs += dt;
    this.mediaSec += (dt / 1000) * this.settings.speed;
    const { scenario, lookaheadMs } = this.settings;

    // 1. Live edge: draw the source frame and hand it to the guard (WASM analysis + queue).
    drawSyntheticFrame(this.sourceCtx, scenario, this.mediaSec, SOURCE_WIDTH, SOURCE_HEIGHT);
    if (this.guard.pushFrame(this.source, this.clockMs, this.mediaSec)) this.recordHistory();

    // 2. Delayed edge: render the frame that has waited `lookaheadMs`, with its planned envelope.
    const rendered = this.guard.renderTick(this.clockMs);

    // 3. Closed loop: read back what the viewer actually sees and analyse it independently.
    //    Must run in the same task as the render (WebGL drawing buffer is not preserved).
    if (!this.isGuardHealthy()) {
      this.proofMetrics = null;
      this.proofStatus = 'unavailable';
    } else if (rendered) {
      try {
        this.onOutputRendered?.(this.outputCanvas);
      } catch {
        /* decorative post-pass failure must never break closed-loop proof */
      }
      try {
        const sample = this.proofSampler.sample(this.outputCanvas);
        if (sample) {
          this.proofMetrics = this.proofCore.analyzeFrame(sample.rgba, this.clockMs).metrics;
          this.proofStatus = 'live';
        } else {
          this.proofStatus = this.proofMetrics ? 'stale' : 'unavailable';
        }
      } catch {
        /* readback failure must not stop playback, but proof must never look fresh/safe */
        this.proofStatus = this.proofMetrics ? 'stale' : 'unavailable';
      }
    }

    // 4. Raw panel shows the same media instant as the guarded panel (both lookahead behind).
    this.displayed = this.findHistory(this.clockMs - lookaheadMs);
    this.drawRaw();

    const rawRate = this.displayed?.rate ?? 0;
    const outRate = this.proofStatus === 'live' ? flashRate(this.proofMetrics) : 0;
    this.peakRaw = Math.max(this.peakRaw, rawRate);
    if (this.proofStatus === 'live') {
      this.peakGuarded = Math.max(this.peakGuarded, outRate);
    }

    if (this.clockMs - this.lastSeriesMs >= 1000 / SERIES_HZ - 0.5) {
      this.lastSeriesMs = this.clockMs;
      this.series.rawLuma.push(this.displayed?.meanLuma ?? 0);
      this.series.outLuma.push(this.proofStatus === 'live' ? (this.proofMetrics?.meanLuma ?? Number.NaN) : Number.NaN);
      this.series.damping.push(this.guard.getTelemetry().dampingStrength);
      this.series.rawRate.push(rawRate);
      this.series.outRate.push(this.proofStatus === 'live' ? outRate : Number.NaN);
    }
  }

  snapshot(): LiveSnapshot {
    const telemetry = this.guard.getTelemetry();
    const raw: StreamReadout = this.displayed
      ? {
          rate: this.displayed.rate,
          hazardLevel: this.displayed.hazardLevel,
          hazardKind: this.displayed.hazardKind,
          meanLuma: this.displayed.meanLuma,
        }
      : { ...EMPTY_READOUT };
    const live = readout(telemetry.metrics);
    const duration = SYNTHETIC_SCENARIOS[this.settings.scenario].durationSec;
    const proofStatus: ProofStatus = this.isGuardHealthy() ? this.proofStatus : 'unavailable';
    return {
      settings: { ...this.settings },
      backend: telemetry.renderer,
      displayedMediaSec: this.displayed ? scenarioTime(this.settings.scenario, this.displayed.mediaSec) : 0,
      liveMediaSec: ((this.mediaSec % duration) + duration) % duration,
      raw,
      guarded: proofStatus === 'live' ? readout(this.proofMetrics) : { ...EMPTY_READOUT },
      proofStatus,
      peakRaw: this.peakRaw,
      peakGuarded: this.peakGuarded,
      dampingStrength: telemetry.dampingStrength,
      redDesatStrength: telemetry.redDesatStrength,
      badge: guardBadge({
        mode: this.settings.mode,
        dampingStrength: telemetry.dampingStrength,
        redDesatStrength: telemetry.redDesatStrength,
        rawLevel: Math.max(live.hazardLevel, raw.hazardLevel),
        rawKind: live.hazardKind | raw.hazardKind,
      }),
      telemetry,
      series: {
        rawLuma: this.series.rawLuma.toArray(),
        outLuma: this.series.outLuma.toArray(),
        damping: this.series.damping.toArray(),
        rawRate: this.series.rawRate.toArray(),
        outRate: this.series.outRate.toArray(),
      },
      heat: this.displayed ? new Uint8Array(this.displayed.heat) : new Uint8Array(TILES),
      audio: this.audio !== null,
    };
  }

  // ---------------------------------------------------------------- audio

  /** Enables the click track. Call from a user gesture (creates / resumes the AudioContext). */
  async enableAudio(createContext?: () => AudioContext): Promise<void> {
    if (this.disposed || this.audio) return;
    this.audio = new MarkerAudio(createContext);
    await this.audio.resume();
    this.syncAudio();
  }

  disableAudio(): void {
    this.audio?.dispose();
    this.audio = null;
  }

  private syncAudio(): void {
    this.audio?.sync({
      scenario: this.settings.scenario,
      mediaSec: this.mediaSec,
      speed: this.settings.speed,
      playing: this.settings.playing,
      delayMs: this.settings.lookaheadMs,
    });
  }

  // ---------------------------------------------------------------- loop

  start(): void {
    if (this.disposed || this.rafHandle !== null) return;
    this.syncAudio();
    const tick = (ts: number): void => {
      this.rafHandle = null;
      if (this.disposed) return;
      const dt = this.lastFrameTs === null ? 1000 / 60 : ts - this.lastFrameTs;
      this.lastFrameTs = ts;
      this.step(dt);
      this.rafHandle = requestAnimationFrame(tick);
    };
    this.rafHandle = requestAnimationFrame(tick);
  }

  stop(): void {
    if (this.rafHandle !== null) cancelAnimationFrame(this.rafHandle);
    this.rafHandle = null;
    this.lastFrameTs = null;
    this.audio?.pause();
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disableAudio();
    this.guard.dispose();
    this.disposed = true;
  }

  // ---------------------------------------------------------------- internals

  private recordHistory(): void {
    const metrics = this.guard.metrics;
    const entry = this.history[this.historyHead];
    entry.wallMs = this.clockMs;
    entry.mediaSec = this.mediaSec;
    entry.rate = flashRate(metrics);
    entry.hazardLevel = metrics?.hazardLevel ?? 0;
    entry.hazardKind = metrics?.hazardKind ?? 0;
    entry.meanLuma = metrics?.meanLuma ?? 0;
    entry.heat.set(this.guard.heatmap);
    this.historyHead = (this.historyHead + 1) % HISTORY;
    this.historyCount = Math.min(this.historyCount + 1, HISTORY);
  }

  /** Newest history entry captured at or before `wallMs`. */
  private findHistory(wallMs: number): HistoryEntry | null {
    for (let i = 1; i <= this.historyCount; i += 1) {
      const entry = this.history[(this.historyHead - i + HISTORY) % HISTORY];
      if (entry.wallMs <= wallMs + 1e-6) return entry;
    }
    return null;
  }

  private clearHistory(): void {
    this.historyHead = 0;
    this.historyCount = 0;
    this.displayed = null;
  }

  private clearSeries(): void {
    for (const ring of Object.values(this.series)) ring.clear();
    this.lastSeriesMs = -Infinity;
    this.resetPeaks();
  }

  private resetPeaks(): void {
    this.peakRaw = 0;
    this.peakGuarded = 0;
  }

  private drawRaw(): void {
    const ctx = this.rawCtx;
    const entry = this.displayed;
    if (!this.rawVisible || !entry) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, SOURCE_WIDTH, SOURCE_HEIGHT);
      return;
    }
    drawSyntheticFrame(ctx, this.settings.scenario, entry.mediaSec, SOURCE_WIDTH, SOURCE_HEIGHT);
    if (this.settings.heatmap) {
      drawHeatmapOverlay(ctx, entry.heat, GRID_W, GRID_H, SOURCE_WIDTH, SOURCE_HEIGHT, {
        opacity: 0.75,
        threshold: 8,
        gridLines: true,
      });
    }
  }
}
