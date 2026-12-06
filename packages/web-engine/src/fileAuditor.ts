import { GRID_H, GRID_W, TILES } from './constants.js';
import { GridSampler } from './gridSampler.js';
import { heatColor } from './renderer.js';
import type { AuditReport, AuditSample, AuditWindow, FrameMetrics, Preset } from './types.js';
import { hazardKindNames, type SafeViewCore } from './wasm.js';

export const AUDIT_ENGINE = 'safeview-core 2.0 (wasm)';

/** One frame of a stream to audit: 48×27 RGBA bytes at a media time. */
export interface AuditFrame {
  rgba: ArrayLike<number> & { length: number };
  timeSec: number;
}

export interface AuditProgress {
  timeSec: number;
  durationSec: number | null;
  /** 0..1 when the duration is known, else null. */
  fraction: number | null;
  analyzedFrames: number;
  windows: number;
}

export interface AuditOptions {
  /** A core used exclusively by this audit (it is reset to `preset`). */
  core: SafeViewCore;
  preset?: Preset;
  fileName?: string | null;
  /** Total media duration; defaults to the last frame time plus one frame. */
  durationSec?: number;
  /** Violation frames separated by at most this gap (s) join one window (default 0.25). */
  mergeGapSec?: number;
  signal?: AbortSignal;
  onProgress?: (progress: AuditProgress) => void;
  /** Called for each analysed frame (heatmap is a live view; copy to keep). */
  onSample?: (sample: AuditSample, heatmap: Uint8Array) => void;
  /** Async audits yield to the event loop every N frames (default 32). */
  yieldEvery?: number;
}

interface OpenWindow {
  startSec: number;
  lastSec: number;
  peakFlashesPerSec: number;
  maxArea: number;
  hazardKind: number;
  heatmap: Uint8Array;
  frameCount: number;
}

/** Incremental core of the auditor: feed analysed metrics, get an `AuditReport`. */
export class AuditAccumulator {
  readonly windows: AuditWindow[] = [];
  analyzedFrames = 0;
  private open: OpenWindow | null = null;
  private firstSec: number | null = null;
  private lastSec: number | null = null;
  private frameSec = 1 / 30;
  private peakFlashes = 0;
  private totalFlashes = 0;

  constructor(
    private readonly preset: Preset = 'standard',
    private readonly mergeGapSec = 0.25,
  ) {}

  get lastTimeSec(): number | null {
    return this.lastSec;
  }

  add(timeSec: number, metrics: FrameMetrics, heatmap: ArrayLike<number>): boolean {
    if (!Number.isFinite(timeSec) || (this.lastSec !== null && timeSec <= this.lastSec)) return false;
    if (this.lastSec !== null) {
      const interval = timeSec - this.lastSec;
      if (interval < 1) this.frameSec = this.analyzedFrames > 1 ? this.frameSec * 0.8 + interval * 0.2 : interval;
    }
    this.firstSec ??= timeSec;
    this.lastSec = timeSec;
    this.analyzedFrames += 1;
    const flashes = Math.max(metrics.lumFlashes1s, metrics.redFlashes1s);
    this.peakFlashes = Math.max(this.peakFlashes, flashes);
    this.totalFlashes = metrics.totalFlashesDetected;

    if (metrics.hazardLevel !== 2) return true;
    const gapLimit = Math.max(this.mergeGapSec, 1.5 * this.frameSec);
    if (this.open && timeSec - this.open.lastSec > gapLimit) this.closeWindow();
    if (!this.open) {
      this.open = {
        startSec: timeSec,
        lastSec: timeSec,
        peakFlashesPerSec: 0,
        maxArea: 0,
        hazardKind: 0,
        heatmap: new Uint8Array(TILES),
        frameCount: 0,
      };
    }
    const win = this.open;
    win.lastSec = timeSec;
    win.frameCount += 1;
    win.peakFlashesPerSec = Math.max(win.peakFlashesPerSec, flashes);
    win.maxArea = Math.max(win.maxArea, metrics.coherentLumArea, metrics.coherentRedArea);
    win.hazardKind |= metrics.hazardKind;
    for (let i = 0; i < TILES && i < heatmap.length; i += 1) {
      if (heatmap[i] > win.heatmap[i]) win.heatmap[i] = heatmap[i];
    }
    return true;
  }

  private closeWindow(): void {
    const win = this.open;
    if (!win) return;
    const endSec = win.lastSec + this.frameSec;
    this.windows.push({
      startSec: round(win.startSec),
      endSec: round(endSec),
      durationSec: round(endSec - win.startSec),
      peakFlashesPerSec: win.peakFlashesPerSec,
      maxAreaPct: round(win.maxArea * 100, 1),
      hazardKind: win.hazardKind,
      peakHeatmap: win.heatmap,
      frameCount: win.frameCount,
    });
    this.open = null;
  }

  finish(options: { durationSec?: number; fileName?: string | null; aborted?: boolean } = {}): AuditReport {
    this.closeWindow();
    const lastSec = this.lastSec ?? 0;
    const durationSec = options.durationSec ?? (this.lastSec === null ? 0 : lastSec + this.frameSec);
    const totalHazardSec = this.windows.reduce((sum, w) => sum + w.durationSec, 0);
    const span = this.lastSec === null ? 0 : lastSec - (this.firstSec ?? 0) + this.frameSec;
    return {
      engine: AUDIT_ENGINE,
      fileName: options.fileName ?? null,
      preset: this.preset,
      gridWidth: GRID_W,
      gridHeight: GRID_H,
      durationSec: round(durationSec),
      analyzedFrames: this.analyzedFrames,
      sampleFps: span > 0 ? round(this.analyzedFrames / span, 2) : 0,
      windows: this.windows,
      totalHazardSec: round(totalHazardSec),
      hazardFraction: durationSec > 0 ? round(Math.min(1, totalHazardSec / durationSec), 4) : 0,
      peakFlashesPerSec: this.peakFlashes,
      maxAreaPct: this.windows.reduce((max, w) => Math.max(max, w.maxAreaPct), 0),
      hazardKind: this.windows.reduce((kind, w) => kind | w.hazardKind, 0),
      totalFlashesDetected: this.totalFlashes,
      verdict: this.windows.length > 0 ? 'fail' : 'pass',
      aborted: options.aborted ?? false,
      generatedAt: new Date().toISOString(),
    };
  }
}

function round(value: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

function analyzeInto(acc: AuditAccumulator, frame: AuditFrame, options: AuditOptions): void {
  const { metrics, heatmap } = options.core.analyzeFrame(frame.rgba, frame.timeSec * 1000);
  if (acc.add(frame.timeSec, metrics, heatmap)) options.onSample?.({ timeSec: frame.timeSec, metrics }, heatmap);
}

function progress(acc: AuditAccumulator, timeSec: number, options: AuditOptions): AuditProgress {
  const duration = options.durationSec ?? null;
  return {
    timeSec,
    durationSec: duration,
    fraction: duration && duration > 0 ? Math.min(1, timeSec / duration) : null,
    analyzedFrames: acc.analyzedFrames,
    windows: acc.windows.length,
  };
}

/** Synchronous audit of an in-memory frame stream (Node / Vitest / workers). */
export function auditVideoFramesSync(frames: Iterable<AuditFrame>, options: AuditOptions): AuditReport {
  const preset = options.preset ?? options.core.preset;
  options.core.reset(preset);
  const acc = new AuditAccumulator(preset, options.mergeGapSec);
  let aborted = false;
  for (const frame of frames) {
    if (options.signal?.aborted) {
      aborted = true;
      break;
    }
    analyzeInto(acc, frame, options);
  }
  options.onProgress?.(progress(acc, acc.lastTimeSec ?? 0, options));
  return acc.finish({ durationSec: options.durationSec, fileName: options.fileName, aborted });
}

/**
 * Audits a (sync or async) stream of 48×27 frames. Cancellation via `signal` resolves with
 * a partial report flagged `aborted: true`.
 */
export async function auditVideoFrames(
  frames: Iterable<AuditFrame> | AsyncIterable<AuditFrame>,
  options: AuditOptions,
): Promise<AuditReport> {
  const preset = options.preset ?? options.core.preset;
  options.core.reset(preset);
  const acc = new AuditAccumulator(preset, options.mergeGapSec);
  const yieldEvery = Math.max(1, options.yieldEvery ?? 32);
  let aborted = false;
  let count = 0;
  const iterable = isAsyncIterable<AuditFrame>(frames) ? frames : toAsync(frames);
  for await (const frame of iterable) {
    if (options.signal?.aborted) {
      aborted = true;
      break;
    }
    analyzeInto(acc, frame, options);
    count += 1;
    if (count % yieldEvery === 0) {
      options.onProgress?.(progress(acc, frame.timeSec, options));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  if (options.signal?.aborted) aborted = true;
  options.onProgress?.(progress(acc, acc.lastTimeSec ?? 0, options));
  return acc.finish({ durationSec: options.durationSec, fileName: options.fileName, aborted });
}

async function* toAsync<T>(items: Iterable<T>): AsyncGenerator<T> {
  yield* items;
}

// ------------------------------------------------------------------ <video> scanner

export interface AuditVideoElementOptions extends Omit<AuditOptions, 'durationSec'> {
  /** Analysis samples per second of media time (default 60; covers up to 30 Hz). */
  sampleFps?: number;
  /** `'seek'` (exact, default) steps `currentTime`; `'playback'` plays muted at `playbackRate`. */
  strategy?: 'seek' | 'playback';
  /** Playback rate for the `'playback'` strategy (default 2). */
  playbackRate?: number;
  /** Per-seek timeout in ms (default 8000). */
  seekTimeoutMs?: number;
}

function abortError(): Error {
  const error = new Error('The audit was aborted');
  error.name = 'AbortError';
  return error;
}

function waitForAnyEvent(
  target: HTMLMediaElement,
  types: readonly string[],
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      for (const type of types) target.removeEventListener(type, onEvent);
      target.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
    };
    const onEvent = (): void => {
      cleanup();
      resolve();
    };
    const onError = (): void => {
      cleanup();
      reject(new Error(`Media error while waiting for "${types.join('/')}"`));
    };
    const onAbort = (): void => {
      cleanup();
      reject(abortError());
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for "${types.join('/')}"`));
    }, timeoutMs);
    for (const type of types) target.addEventListener(type, onEvent, { once: true });
    target.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForEvent(
  target: HTMLMediaElement,
  type: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<void> {
  return waitForAnyEvent(target, [type], signal, timeoutMs);
}

function seekFrames(
  video: HTMLVideoElement,
  sampler: GridSampler,
  duration: number,
  options: AuditVideoElementOptions,
): AsyncGenerator<AuditFrame> {
  const fps = Math.min(Math.max(options.sampleFps ?? 60, 1), 120);
  const timeout = options.seekTimeoutMs ?? 8000;
  return (async function* () {
    const total = Math.floor(duration * fps);
    for (let i = 0; i < total; i += 1) {
      if (options.signal?.aborted) return;
      const t = i / fps;
      if (Math.abs(video.currentTime - t) > 1e-6) {
        const seeked = waitForEvent(video, 'seeked', options.signal, timeout);
        video.currentTime = t;
        try {
          await seeked;
        } catch (error) {
          if ((error as Error).name === 'AbortError') return;
          throw error;
        }
      }
      if (video.readyState < 2) {
        try {
          await waitForAnyEvent(video, ['loadeddata', 'canplay'], options.signal, timeout);
        } catch (error) {
          if ((error as Error).name === 'AbortError') return;
          throw error;
        }
      }
      if (options.signal?.aborted) return;
      const sample = sampler.sample(video);
      if (sample) yield { rgba: sample.rgba, timeSec: t };
    }
  })();
}

function playbackFrames(
  video: HTMLVideoElement,
  sampler: GridSampler,
  options: AuditVideoElementOptions,
): AsyncGenerator<AuditFrame> {
  type Rvfc = HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime: number }) => void) => number;
    cancelVideoFrameCallback?: (handle: number) => void;
  };
  const v = video as Rvfc;
  return (async function* () {
    const pending: AuditFrame[] = [];
    let done = false;
    let wake: (() => void) | null = null;
    let failure: unknown = null;
    let rvfcHandle: number | null = null;
    let rafHandle: number | null = null;
    const notify = (): void => {
      wake?.();
      wake = null;
    };
    const onFrame = (mediaTime: number): void => {
      if (done) return;
      try {
        const sample = sampler.sample(video);
        if (sample) pending.push({ rgba: sample.rgba.slice(), timeSec: mediaTime });
      } catch (error) {
        failure = error;
        done = true;
      }
      notify();
    };
    const schedule = (): void => {
      if (done) return;
      if (v.requestVideoFrameCallback) {
        rvfcHandle = v.requestVideoFrameCallback((_now, meta) => {
          rvfcHandle = null;
          if (done) return;
          onFrame(meta.mediaTime);
          schedule();
        });
      } else {
        rafHandle = requestAnimationFrame(() => {
          rafHandle = null;
          if (done) return;
          onFrame(video.currentTime);
          schedule();
        });
      }
    };
    const onEnded = (): void => {
      done = true;
      notify();
    };
    const onError = (): void => {
      failure = new Error('Media playback error during audit');
      done = true;
      notify();
    };
    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onError);
    try {
      video.currentTime = 0;
      video.playbackRate = options.playbackRate ?? 2;
      await video.play();
      schedule();
      while (!done || pending.length > 0) {
        if (options.signal?.aborted) break;
        const next = pending.shift();
        if (next) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 250);
        });
      }
      if (failure) throw failure;
    } finally {
      done = true;
      if (rvfcHandle !== null && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(rvfcHandle);
      if (rafHandle !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafHandle);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('error', onError);
      video.pause();
    }
  })();
}

/**
 * Scans a local `<video>` (e.g. an object URL for a user-selected MP4/WebM) entirely in the
 * browser. Use a dedicated, detached video element: its playback state is taken over.
 * Throws `SecurityError` for cross-origin media without CORS.
 */
export async function auditVideoElement(
  video: HTMLVideoElement,
  options: AuditVideoElementOptions,
): Promise<AuditReport> {
  if (options.signal?.aborted) throw abortError();
  if (video.readyState < 1) await waitForEvent(video, 'loadedmetadata', options.signal, 30_000);
  if (video.duration === Infinity) {
    // MediaRecorder WebM files often lack a duration: seeking far past the end makes the
    // browser scan the file and publish the real duration.
    const ignoreTimeout = (error: unknown): undefined => {
      if ((error as Error)?.name === 'AbortError') throw error;
      return undefined;
    };
    const changed = waitForEvent(video, 'durationchange', options.signal, 15_000).catch(ignoreTimeout);
    const settled = waitForEvent(video, 'seeked', options.signal, 15_000).catch(ignoreTimeout);
    video.currentTime = Number.MAX_SAFE_INTEGER;
    await Promise.all([changed, settled]);
    if (options.signal?.aborted) throw abortError();
  }
  const duration = video.duration;
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('auditVideoElement requires media with a finite duration');
  }
  video.muted = true;
  video.pause();
  const sampler = new GridSampler(options.core.gridWidth, options.core.gridHeight);
  const frames =
    options.strategy === 'playback'
      ? playbackFrames(video, sampler, options)
      : seekFrames(video, sampler, duration, options);
  return auditVideoFrames(frames, { ...options, durationSec: duration });
}

// ------------------------------------------------------------------ HTML report

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function formatTimecode(sec: number): string {
  const sign = sec < 0 ? '-' : '';
  const abs = Math.abs(sec);
  const m = Math.floor(abs / 60);
  const s = abs - m * 60;
  return `${sign}${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
}

function heatmapSvg(heatmap: ArrayLike<number>, gridW = GRID_W, gridH = GRID_H): string {
  // Quantize to 16 levels and merge horizontal runs so a full-frame strobe stays ~27 rects.
  const level = (v: number): number => (v >= 8 ? Math.min(15, v >> 4) : -1);
  const rects: string[] = [];
  for (let y = 0; y < gridH; y += 1) {
    let x = 0;
    while (x < gridW) {
      const q = level(heatmap[y * gridW + x]);
      let run = 1;
      while (x + run < gridW && level(heatmap[y * gridW + x + run]) === q) run += 1;
      if (q >= 0) {
        const value = (q << 4) + 8;
        const [r, g, b] = heatColor(value / 255);
        rects.push(
          `<rect x="${x}" y="${y}" width="${run}" height="1" fill="rgb(${r},${g},${b})" fill-opacity="${(0.25 + 0.75 * (value / 255)).toFixed(2)}"/>`,
        );
      }
      x += run;
    }
  }
  return `<svg class="heat" viewBox="0 0 ${gridW} ${gridH}" preserveAspectRatio="none" shape-rendering="crispEdges" role="img" aria-label="Spatial hazard heatmap"><rect width="${gridW}" height="${gridH}" fill="#111827"/>${rects.join('')}</svg>`;
}

function kindLabel(kind: number): string {
  const names = hazardKindNames(kind);
  if (names.length === 0) return '—';
  return names
    .map((n) => (n === 'luminance' ? 'General flash' : n === 'saturated-red' ? 'Saturated red' : 'Extended (≥5 s)'))
    .join(' + ');
}

/** Self-contained, printable HTML compliance report (no external assets). */
export function formatAuditReportHtml(report: AuditReport, options: { title?: string } = {}): string {
  const title = options.title ?? 'SafeView Photosensitivity Audit';
  const pass = report.verdict === 'pass';
  const gridW = Number.isFinite(report.gridWidth) && report.gridWidth > 0 ? Math.trunc(report.gridWidth) : GRID_W;
  const gridH = Number.isFinite(report.gridHeight) && report.gridHeight > 0 ? Math.trunc(report.gridHeight) : GRID_H;
  const sampleFps = Number.isFinite(report.sampleFps) && report.sampleFps > 0 ? report.sampleFps : 0;
  const nyquistHz = sampleFps > 0 ? (sampleFps / 2).toFixed(1).replace(/\.0$/, '') : '0';
  const sampleFpsLabel = sampleFps > 0 ? sampleFps.toFixed(1).replace(/\.0$/, '') : '0';
  const durationSec = Number.isFinite(report.durationSec) ? report.durationSec : 0;
  const totalHazardSec = Number.isFinite(report.totalHazardSec) ? report.totalHazardSec : 0;
  const hazardFraction = Number.isFinite(report.hazardFraction) ? report.hazardFraction : 0;
  const peakFlashesPerSec = Number.isFinite(report.peakFlashesPerSec) ? Math.trunc(report.peakFlashesPerSec) : 0;
  const maxAreaPct = Number.isFinite(report.maxAreaPct) ? report.maxAreaPct : 0;
  const analyzedFrames = Number.isFinite(report.analyzedFrames) ? Math.trunc(report.analyzedFrames) : 0;
  const incomplete = Boolean(report.aborted) || analyzedFrames === 0;
  const verdictLabel = !pass ? (report.aborted ? 'PARTIAL · FAIL' : 'FAIL') : incomplete ? 'INCOMPLETE' : 'PASS';
  const verdictBg = !pass ? 'var(--fail)' : incomplete ? 'var(--warn)' : 'var(--pass)';
  const verdictNote = incomplete
    ? analyzedFrames === 0
      ? 'No frames analysed'
      : `Scan cancelled after ${analyzedFrames} frames (${sampleFpsLabel} fps, ≤${nyquistHz} Hz)`
    : `at ${sampleFpsLabel} fps sampling (covers ≤${nyquistHz} Hz)`;
  const rows = report.windows
    .map(
      (w, i) => `<tr>
  <td>${i + 1}</td>
  <td>${escapeHtml(formatTimecode(Number(w.startSec) || 0))} – ${escapeHtml(formatTimecode(Number(w.endSec) || 0))}</td>
  <td>${(Number(w.durationSec) || 0).toFixed(2)} s</td>
  <td>${Math.trunc(Number(w.peakFlashesPerSec) || 0)}</td>
  <td>${(Number(w.maxAreaPct) || 0).toFixed(1)}%</td>
  <td>${escapeHtml(kindLabel(Number(w.hazardKind) || 0))}</td>
  <td>${heatmapSvg(w.peakHeatmap, gridW, gridH)}</td>
</tr>`,
    )
    .join('\n');
  const fileName = report.fileName ? escapeHtml(String(report.fileName)) : 'Untitled media';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — ${fileName}</title>
<style>
:root { color-scheme: light; --fg:#111827; --muted:#6b7280; --line:#e5e7eb; --pass:#047857; --warn:#b45309; --fail:#b91c1c; }
* { box-sizing: border-box; }
body { margin: 0; padding: 32px; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--fg); background: #fff; }
header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 2px solid var(--fg); padding-bottom: 12px; }
h1 { font-size: 20px; margin: 0 0 4px; }
.meta { color: var(--muted); font-size: 12px; }
.verdict-wrap { text-align: right; }
.verdict { font-weight: 700; font-size: 18px; padding: 6px 14px; border-radius: 6px; color: #fff; background: ${verdictBg}; white-space: nowrap; display: inline-block; }
.verdict-note { margin-top: 4px; color: var(--muted); font-size: 11px; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 20px 0; }
.stat { border: 1px solid var(--line); border-radius: 6px; padding: 10px 12px; }
.stat b { display: block; font-size: 18px; }
.stat span { color: var(--muted); font-size: 12px; }
table { width: 100%; border-collapse: collapse; margin-top: 8px; }
th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--line); vertical-align: middle; }
th { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
.heat { width: 144px; height: 81px; display: block; border-radius: 3px; }
.empty { padding: 24px; text-align: center; color: var(--pass); border: 1px dashed var(--line); border-radius: 6px; }
.empty--warn { color: var(--warn); }
footer { margin-top: 24px; color: var(--muted); font-size: 11px; }
@media print { body { padding: 0; } tr { break-inside: avoid; } }
</style>
</head>
<body>
<header>
  <div>
    <h1>${escapeHtml(title)}</h1>
    <div><strong>${fileName}</strong></div>
    <div class="meta">Generated ${escapeHtml(String(report.generatedAt))} · ${escapeHtml(String(report.engine))} · preset: ${escapeHtml(String(report.preset))} · ${gridW}×${gridH} analysis grid · ${sampleFpsLabel} fps sample (≤${nyquistHz} Hz)${report.aborted ? ' · <strong>scan cancelled — partial results</strong>' : ''}</div>
  </div>
  <div class="verdict-wrap">
    <div class="verdict">${verdictLabel}</div>
    <div class="verdict-note">${verdictNote}</div>
  </div>
</header>
<section class="stats">
  <div class="stat"><b>${escapeHtml(formatTimecode(durationSec))}</b><span>Duration</span></div>
  <div class="stat"><b>${report.windows.length}</b><span>Violation windows</span></div>
  <div class="stat"><b>${totalHazardSec.toFixed(2)} s</b><span>Hazardous time (${(hazardFraction * 100).toFixed(1)}%)</span></div>
  <div class="stat"><b>${peakFlashesPerSec}</b><span>Peak flashes / s</span></div>
  <div class="stat"><b>${maxAreaPct.toFixed(1)}%</b><span>Max flashing area</span></div>
  <div class="stat"><b>${analyzedFrames}</b><span>Frames analysed (${sampleFpsLabel} fps)</span></div>
</section>
<h2>Violation windows</h2>
${
  report.windows.length === 0
    ? incomplete
      ? `<div class="empty empty--warn">Scan incomplete (${analyzedFrames} frames analysed). Partial results are not a full pass.</div>`
      : `<div class="empty">No flashing sequences exceeded the selected preset at ${sampleFpsLabel} fps sampling (may miss flicker faster than ${nyquistHz} Hz).</div>`
    : `<table>
<thead><tr><th>#</th><th>Time</th><th>Duration</th><th>Peak flashes/s</th><th>Max area</th><th>Type</th><th>Where</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`
}
<footer>
  Thresholds follow ITU-R BT.1702-3 / WCAG 2.3.1 SDR general-flash and CIE 1976 UCS saturated-red criteria (standard: &gt;3 flashes in any 1 s across ≥25% full-screen or a coherent 24×14 local window ≥12.5% of the screen).
  Sampling at ${sampleFpsLabel} fps covers flicker up to ${nyquistHz} Hz; higher-frame-rate flicker requires sampling at the native frame rate (e.g. safeview-cli).
  This automated screening report is an aid and does not replace a certified broadcast test or medical device.
  All analysis ran locally; no media left the device.
</footer>
</body>
</html>
`;
}
