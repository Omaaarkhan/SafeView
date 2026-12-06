import {
  formatAuditReportHtml,
  formatTimecode,
  hazardKindNames,
  type AuditReport,
  type AuditWindow,
  type FrameMetrics,
} from '@safeview/web-engine';
import { flashRate, hazardKindLabel } from './format';

/** Growable columnar store of per-frame audit samples (cheap to append 100k+ frames). */
export class AuditSeries {
  length = 0;
  time = new Float64Array(1024);
  luma = new Float32Array(1024);
  rate = new Float32Array(1024);
  risk = new Float32Array(1024);
  level = new Uint8Array(1024);

  push(timeSec: number, metrics: Pick<FrameMetrics, 'meanLuma' | 'lumFlashes1s' | 'redFlashes1s' | 'riskScore' | 'hazardLevel'>): void {
    if (this.length === this.time.length) this.grow();
    const i = this.length;
    this.time[i] = timeSec;
    this.luma[i] = metrics.meanLuma;
    this.rate[i] = flashRate(metrics);
    this.risk[i] = metrics.riskScore;
    this.level[i] = metrics.hazardLevel;
    this.length += 1;
  }

  get lastTime(): number {
    return this.length > 0 ? this.time[this.length - 1] : 0;
  }

  private grow(): void {
    const size = this.time.length * 2;
    const grow = <T extends Float64Array | Float32Array | Uint8Array>(src: T, make: (n: number) => T): T => {
      const next = make(size);
      next.set(src);
      return next;
    };
    this.time = grow(this.time, (n) => new Float64Array(n));
    this.luma = grow(this.luma, (n) => new Float32Array(n));
    this.rate = grow(this.rate, (n) => new Float32Array(n));
    this.risk = grow(this.risk, (n) => new Float32Array(n));
    this.level = grow(this.level, (n) => new Uint8Array(n));
  }
}

export interface TimelineBin {
  t0: number;
  t1: number;
  /** False when no sample fell into the bin (not yet scanned). */
  filled: boolean;
  lumaMin: number;
  lumaMax: number;
  lumaMean: number;
  rateMax: number;
  riskMax: number;
  levelMax: number;
}

/** Reduces samples to `bins` equal-width columns over `[0, durationSec]` for the SVG timeline. */
export function binTimeline(series: AuditSeries, durationSec: number, bins: number): TimelineBin[] {
  const count = Math.max(1, Math.floor(bins));
  const span = durationSec > 0 ? durationSec : Math.max(series.lastTime, 1e-3);
  const width = span / count;
  const out: TimelineBin[] = [];
  for (let b = 0; b < count; b += 1) {
    out.push({ t0: b * width, t1: (b + 1) * width, filled: false, lumaMin: 1, lumaMax: 0, lumaMean: 0, rateMax: 0, riskMax: 0, levelMax: 0 });
  }
  const sums = new Float64Array(count);
  const counts = new Uint32Array(count);
  for (let i = 0; i < series.length; i += 1) {
    const b = Math.min(count - 1, Math.max(0, Math.floor(series.time[i] / width)));
    const bin = out[b];
    const luma = series.luma[i];
    bin.filled = true;
    if (luma < bin.lumaMin) bin.lumaMin = luma;
    if (luma > bin.lumaMax) bin.lumaMax = luma;
    if (series.rate[i] > bin.rateMax) bin.rateMax = series.rate[i];
    if (series.risk[i] > bin.riskMax) bin.riskMax = series.risk[i];
    if (series.level[i] > bin.levelMax) bin.levelMax = series.level[i];
    sums[b] += luma;
    counts[b] += 1;
  }
  for (let b = 0; b < count; b += 1) {
    if (counts[b] > 0) out[b].lumaMean = sums[b] / counts[b];
    else {
      out[b].lumaMin = 0;
      out[b].lumaMax = 0;
    }
  }
  return out;
}

export interface AuditKpis {
  scannedSec: number;
  durationSec: number;
  windows: number;
  peakFlashesPerSec: number;
  maxAreaPct: number;
  hazardTypes: string;
  hazardKindNames: string[];
  totalHazardSec: number;
  hazardFraction: number;
  verdict: 'PASS' | 'FAIL' | 'PARTIAL · FAIL' | 'PARTIAL · PASS';
  verdictTone: 'safe' | 'hazard' | 'ramp';
}

/** KPI strip values. `scannedSec` is the analysed prefix (less than the duration when cancelled). */
export function summarizeReport(report: AuditReport, scannedSec?: number): AuditKpis {
  const scanned = report.aborted ? Math.min(scannedSec ?? report.durationSec, report.durationSec) : report.durationSec;
  const fail = report.verdict === 'fail';
  let verdict: AuditKpis['verdict'] = fail ? 'FAIL' : 'PASS';
  if (report.aborted) verdict = fail ? 'PARTIAL · FAIL' : 'PARTIAL · PASS';
  return {
    scannedSec: scanned,
    durationSec: report.durationSec,
    windows: report.windows.length,
    peakFlashesPerSec: report.peakFlashesPerSec,
    maxAreaPct: report.maxAreaPct,
    hazardTypes: report.hazardKind ? hazardKindLabel(report.hazardKind) : 'None',
    hazardKindNames: hazardKindNames(report.hazardKind),
    totalHazardSec: report.totalHazardSec,
    hazardFraction: report.hazardFraction,
    verdict,
    verdictTone: fail ? 'hazard' : report.aborted ? 'ramp' : 'safe',
  };
}

export interface JsonAuditWindow extends Omit<AuditWindow, 'peakHeatmap'> {
  startTimecode: string;
  endTimecode: string;
  hazardKinds: string[];
  /** Row-major 48×27 peak heatmap (0..255). */
  peakHeatmap: number[];
}

export interface JsonAuditReport extends Omit<AuditReport, 'windows'> {
  hazardKinds: string[];
  windows: JsonAuditWindow[];
}

/** Plain-JSON view of a report (typed arrays → number arrays, plus readable timecodes/kinds). */
export function reportToJsonObject(report: AuditReport): JsonAuditReport {
  return {
    ...report,
    hazardKinds: hazardKindNames(report.hazardKind),
    windows: report.windows.map((w) => ({
      ...w,
      startTimecode: formatTimecode(w.startSec),
      endTimecode: formatTimecode(w.endSec),
      hazardKinds: hazardKindNames(w.hazardKind),
      peakHeatmap: Array.from(w.peakHeatmap),
    })),
  };
}

export function reportToJson(report: AuditReport): string {
  return `${JSON.stringify(reportToJsonObject(report), null, 2)}\n`;
}

/** Inverse of `reportToJson` (restores typed heatmaps), for re-loading exported reports. */
export function reportFromJson(json: string): AuditReport {
  const parsed = JSON.parse(json) as JsonAuditReport;
  const { hazardKinds: _kinds, ...rest } = parsed;
  void _kinds;
  return {
    ...rest,
    windows: parsed.windows.map(({ startTimecode: _s, endTimecode: _e, hazardKinds: _k, ...w }) => {
      void _s;
      void _e;
      void _k;
      return { ...w, peakHeatmap: Uint8Array.from(w.peakHeatmap) };
    }),
  };
}

export function reportToHtml(report: AuditReport): string {
  return formatAuditReportHtml(report, { title: 'SafeView Photosensitivity Audit' });
}

/** `clip.final.mov` → `safeview-audit-clip.final.json` (filesystem-safe). */
export function exportFileName(fileName: string | null | undefined, extension: 'json' | 'html'): string {
  const base = (fileName ?? 'media').replace(/\.[^./\\]+$/, '') || 'media';
  const safe =
    base
      .replace(/[^\w.-]+/g, '-')
      .replace(/\.{2,}/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '') || 'media';
  return `safeview-audit-${safe}.${extension}`;
}

/** Triggers a browser download of `contents`. */
export function downloadText(contents: string, fileName: string, type: string): void {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const ACCEPTED_VIDEO = 'video/mp4,video/webm,video/quicktime,video/x-m4v,.mp4,.m4v,.webm,.mov';

export function isProbablyVideo(file: Pick<File, 'name' | 'type'>): boolean {
  if (file.type.startsWith('video/')) return true;
  return /\.(mp4|m4v|webm|mov|mkv|ogv)$/i.test(file.name);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}
