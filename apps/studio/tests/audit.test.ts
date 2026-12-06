import {
  auditVideoFramesSync,
  generateSyntheticFrames,
  type AuditReport,
  type AuditSample,
} from '@safeview/web-engine';
import { describe, expect, it } from 'vitest';
import { createCore } from '../src/lib/core';
import {
  AuditSeries,
  binTimeline,
  exportFileName,
  isProbablyVideo,
  reportFromJson,
  reportToHtml,
  reportToJson,
  reportToJsonObject,
  summarizeReport,
} from '../src/lib/audit';

/** Real audit of the 10 s synthetic strobe (two bursts) through the WASM core. */
async function strobeAudit(): Promise<{ report: AuditReport; series: AuditSeries }> {
  const core = await createCore('standard');
  const series = new AuditSeries();
  const frames = Array.from(generateSyntheticFrames('strobe-8hz', { fps: 30 }), (f) => ({ rgba: f.rgba, timeSec: f.mediaTimeSec }));
  const report = auditVideoFramesSync(frames, {
    core,
    preset: 'standard',
    fileName: 'demo clip.final.mov',
    onSample: (sample: AuditSample) => series.push(sample.timeSec, sample.metrics),
  });
  return { report, series };
}

describe('audit report helpers', () => {
  it('summarises a failing report into KPI strip values', async () => {
    const { report } = await strobeAudit();
    expect(report.verdict).toBe('fail');
    expect(report.windows.length).toBe(2);
    const kpis = summarizeReport(report);
    expect(kpis.verdict).toBe('FAIL');
    expect(kpis.verdictTone).toBe('hazard');
    expect(kpis.windows).toBe(2);
    expect(kpis.peakFlashesPerSec).toBeGreaterThanOrEqual(7);
    expect(kpis.maxAreaPct).toBeGreaterThan(90);
    expect(kpis.hazardTypes).toBe('Luminance');
    expect(kpis.scannedSec).toBeCloseTo(report.durationSec, 3);
  });

  it('marks cancelled scans as partial and reports the scanned prefix', async () => {
    const { report } = await strobeAudit();
    const partial: AuditReport = { ...report, aborted: true, windows: [], verdict: 'pass' };
    const kpis = summarizeReport(partial, 1.75);
    expect(kpis.verdict).toBe('PARTIAL · PASS');
    expect(kpis.verdictTone).toBe('ramp');
    expect(kpis.scannedSec).toBe(1.75);
  });

  it('exports JSON with plain heatmap arrays and round-trips it', async () => {
    const { report } = await strobeAudit();
    const json = reportToJson(report);
    const parsed = JSON.parse(json);
    expect(parsed.verdict).toBe('fail');
    expect(parsed.hazardKinds).toEqual(['luminance']);
    expect(Array.isArray(parsed.windows[0].peakHeatmap)).toBe(true);
    expect(parsed.windows[0].peakHeatmap).toHaveLength(48 * 27);
    expect(parsed.windows[0].startTimecode).toMatch(/^00:0\d\.\d\d$/);

    const restored = reportFromJson(json);
    expect(restored.windows[0].peakHeatmap).toBeInstanceOf(Uint8Array);
    expect(Array.from(restored.windows[0].peakHeatmap)).toEqual(Array.from(report.windows[0].peakHeatmap));
    expect(restored.windows[1].startSec).toBe(report.windows[1].startSec);
    expect(reportToJsonObject(report).windows[0]).not.toHaveProperty('peakHeatmap.buffer');
  });

  it('exports a self-contained printable HTML report', async () => {
    const { report } = await strobeAudit();
    const html = reportToHtml(report);
    expect(html.startsWith('<!doctype html>') || html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('SafeView Photosensitivity Audit');
    expect(html).toContain('demo clip.final.mov');
    expect(html).not.toMatch(/<script|https?:\/\//i);
  });

  it('builds safe export file names', () => {
    expect(exportFileName('demo clip.final.mov', 'json')).toBe('safeview-audit-demo-clip.final.json');
    expect(exportFileName('../weird/../name?.mp4', 'html')).toBe('safeview-audit-weird-name.html');
    expect(exportFileName(null, 'html')).toBe('safeview-audit-media.html');
  });

  it('accepts common video files only', () => {
    expect(isProbablyVideo({ name: 'a.mov', type: '' })).toBe(true);
    expect(isProbablyVideo({ name: 'a.bin', type: 'video/webm' })).toBe(true);
    expect(isProbablyVideo({ name: 'notes.txt', type: 'text/plain' })).toBe(false);
  });
});

describe('timeline binning', () => {
  it('reduces samples to fixed columns with min/max luminance and peak rate', async () => {
    const { series, report } = await strobeAudit();
    expect(series.length).toBe(report.analyzedFrames);
    const bins = binTimeline(series, 10, 20); // 0.5 s per bin
    expect(bins).toHaveLength(20);
    expect(bins.every((b) => b.filled)).toBe(true);
    // 0–0.5 s is the calm intro, 3.0–3.5 s sits inside the first burst.
    expect(bins[0].rateMax).toBe(0);
    expect(bins[0].lumaMax - bins[0].lumaMin).toBeLessThan(0.05);
    expect(bins[6].rateMax).toBeGreaterThanOrEqual(4);
    expect(bins[6].lumaMax - bins[6].lumaMin).toBeGreaterThan(0.9);
    expect(bins[6].levelMax).toBe(2);
  });

  it('leaves the unscanned tail empty while a scan is in progress', () => {
    const series = new AuditSeries();
    for (let i = 0; i < 3000; i += 1) {
      series.push(i / 30, { meanLuma: 0.5, lumFlashes1s: 0, redFlashes1s: 0, riskScore: 0, hazardLevel: 0 });
    }
    expect(series.length).toBe(3000); // grew past the initial 1024 capacity
    const bins = binTimeline(series, 200, 10);
    expect(bins.filter((b) => b.filled)).toHaveLength(5);
    expect(bins[9].filled).toBe(false);
  });
});
