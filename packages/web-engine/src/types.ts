/** Detection thresholds. `standard` = WCAG 2.3.1 / ITU-R BT.1702 defaults, `strict` = more sensitive. */
export type Preset = 'standard' | 'strict';

/**
 * How delayed frames are mitigated when a violation lies inside the lookahead window.
 * - `smart-damp`: linear-light slew limiting anchored at attack onset (preserves scene content).
 * - `soft-dim`: smooth linear-light dimming toward a safe floor.
 * - `blackout`: fade to black while a hazard is being mitigated.
 * - `passthrough`: delay only, never modify pixels (diagnostics / A-B comparison).
 */
export type MitigationMode = 'smart-damp' | 'soft-dim' | 'blackout' | 'passthrough';

/** 0 = safe, 1 = rising risk / releasing, 2 = confirmed violation. */
export type HazardLevel = 0 | 1 | 2;

/**
 * Bitmask of `HAZARD_LUMINANCE` (1) | `HAZARD_SATURATED_RED` (2) | `HAZARD_EXTENDED` (4).
 * 0 means no hazard.
 */
export type HazardKind = number;

/** Human-readable hazard-kind flags. */
export type HazardKindName = 'luminance' | 'saturated-red' | 'extended';

/** Decoded `Metrics::to_abi_array()` (16 values). */
export interface FrameMetrics {
  /** Mean linear luminance of the grid, 0..1. */
  meanLuma: number;
  /** Largest per-tile linear luminance change vs. the previous frame. */
  maxLumaDelta: number;
  /** General flashes counted within the trailing 1 s window. */
  lumFlashes1s: number;
  /** Saturated-red flashes counted within the trailing 1 s window. */
  redFlashes1s: number;
  /** Fraction (0..1) of tiles with a coherent luminance transition this frame. */
  coherentLumArea: number;
  /** Fraction (0..1) of tiles with a coherent saturated-red transition this frame. */
  coherentRedArea: number;
  /** Projected risk, 0..1 (1 = confirmed violation). */
  riskScore: number;
  hazardLevel: HazardLevel;
  hazardKind: HazardKind;
  /** Analyzer-side (reactive) damping envelope; the lookahead queue computes the proactive one. */
  dampingStrength: number;
  redDesatStrength: number;
  dimFactor: number;
  maxLumaSlew: number;
  totalFlashesDetected: number;
  totalHazardsMitigated: number;
  frameCount: number;
}

/** Minimal hazard signal accepted by `LookaheadQueue.push` (a `FrameMetrics` satisfies it). */
export interface HazardSignal {
  hazardLevel: number;
  hazardKind: number;
}

export type GuardStatus =
  /** Created but no frame analysed yet. */
  | 'idle'
  /** Analysing and mitigating frames. */
  | 'active'
  /** Media is paused; the delayed tail is draining. */
  | 'paused'
  /** `setEnabled(false)`: no delay, no mitigation. */
  | 'disabled'
  /** Frames cannot be read back because the media is cross-origin without CORS. */
  | 'cors-blocked'
  /** Frames read back blank because the media is DRM (EME) protected. */
  | 'drm-blocked'
  /** An unexpected failure stopped the guard; playback itself is unaffected. */
  | 'error'
  | 'disposed';

export type AudioSyncStatus = 'synced' | 'suspended' | 'bypassed' | 'unavailable';

export type RendererBackend = 'webgl2' | 'canvas2d' | 'none';

export interface GuardTelemetry {
  status: GuardStatus;
  enabled: boolean;
  mode: MitigationMode;
  preset: Preset;
  lookaheadMs: number;
  audio: AudioSyncStatus;
  renderer: RendererBackend;
  /** Source-side (leading edge) analysis of the newest captured frame. */
  metrics: FrameMetrics | null;
  hazardLevel: HazardLevel;
  hazardKind: HazardKind;
  /** Proactive envelope applied to the frame currently displayed. */
  dampingStrength: number;
  redDesatStrength: number;
  maxLumaSlew: number;
  dimFactor: number;
  /** Frames currently buffered in the lookahead queue. */
  queueDepth: number;
  /** Frames evicted by the safety cap or skipped while catching up. */
  droppedFrames: number;
  /** Analysed frames per second (leading edge), smoothed. */
  analysisFps: number;
  /** Media time (s) of the newest analysed frame, if known. */
  mediaTimeSec: number | null;
  /** Wall-clock timestamp (ms) of this telemetry sample. */
  timestampMs: number;
  /** Optional human-readable detail (block reason, error message). */
  message?: string;
}

/** One analysed frame of an audit. */
export interface AuditSample {
  timeSec: number;
  metrics: FrameMetrics;
}

/** A merged run of consecutive violation frames. */
export interface AuditWindow {
  startSec: number;
  endSec: number;
  durationSec: number;
  /** Highest `max(lumFlashes1s, redFlashes1s)` within the window. */
  peakFlashesPerSec: number;
  /** Highest coherent transition area within the window, in percent (0..100). */
  maxAreaPct: number;
  /** OR of the hazard kinds seen within the window. */
  hazardKind: HazardKind;
  /** Per-tile maximum of the 48×27 heatmap across the window. */
  peakHeatmap: Uint8Array;
  frameCount: number;
}

export interface AuditReport {
  engine: string;
  fileName: string | null;
  preset: Preset;
  gridWidth: number;
  gridHeight: number;
  durationSec: number;
  analyzedFrames: number;
  /** Mean analysed frames per second of media time. */
  sampleFps: number;
  windows: AuditWindow[];
  totalHazardSec: number;
  /** Fraction (0..1) of the media duration covered by violation windows. */
  hazardFraction: number;
  peakFlashesPerSec: number;
  maxAreaPct: number;
  hazardKind: HazardKind;
  totalFlashesDetected: number;
  verdict: 'pass' | 'fail';
  /** True when the scan was cancelled; the report covers only the scanned prefix. */
  aborted: boolean;
  generatedAt: string;
}

export type SyntheticScenarioId =
  | 'strobe-8hz'
  | 'red-8hz'
  | 'sine-10hz'
  | 'localized-30'
  | 'pan-clean'
  | 'slow-pulse';
