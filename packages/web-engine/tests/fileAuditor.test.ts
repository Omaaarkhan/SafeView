import { describe, expect, it, vi } from 'vitest';
import {
  AuditAccumulator,
  HAZARD_LUMINANCE,
  HAZARD_SATURATED_RED,
  TILES,
  auditVideoElement,
  auditVideoFrames,
  auditVideoFramesSync,
  formatAuditReportHtml,
  formatTimecode,
  generateSyntheticFrames,
  safeMetrics,
  type AuditFrame,
  type AuditProgress,
  type SyntheticScenarioId,
} from '../src/index.js';
import { MockCanvas } from './canvasMocks.js';
import { loadCore } from './helpers.js';

function frames(id: SyntheticScenarioId, fps = 30): AuditFrame[] {
  return [...generateSyntheticFrames(id, { fps })].map((f) => ({ rgba: f.rgba, timeSec: f.mediaTimeSec }));
}

describe('auditVideoFrames', () => {
  it('merges violation frames of the 8 Hz strobe into one window per burst', async () => {
    const core = await loadCore();
    const report = auditVideoFramesSync(frames('strobe-8hz'), { core, fileName: 'strobe.mp4', durationSec: 10 });
    expect(report.verdict).toBe('fail');
    expect(report.windows).toHaveLength(2);
    const [a, b] = report.windows;
    expect(a.startSec).toBeGreaterThanOrEqual(2.5);
    expect(a.startSec).toBeLessThan(3.2);
    expect(a.endSec).toBeGreaterThan(4.5);
    expect(a.endSec).toBeLessThan(6.1);
    expect(b.startSec).toBeGreaterThanOrEqual(7.0);
    expect(b.endSec).toBeLessThan(9.6);
    expect(a.durationSec).toBeCloseTo(a.endSec - a.startSec, 3);
    expect(a.peakFlashesPerSec).toBe(8);
    expect(a.maxAreaPct).toBe(100);
    expect(a.hazardKind).toBe(HAZARD_LUMINANCE);
    expect(a.peakHeatmap).toHaveLength(TILES);
    expect(Math.max(...a.peakHeatmap)).toBe(255);
    expect(report.peakFlashesPerSec).toBe(8);
    expect(report.analyzedFrames).toBe(300);
    expect(report.sampleFps).toBeCloseTo(30, 0);
    expect(report.totalHazardSec).toBeCloseTo(a.durationSec + b.durationSec, 3);
    expect(report.hazardFraction).toBeCloseTo(report.totalHazardSec / 10, 3);
    expect(report.fileName).toBe('strobe.mp4');
    expect(report.aborted).toBe(false);
  });

  it('passes the clean checkerboard pan with zero windows', async () => {
    const core = await loadCore();
    const report = auditVideoFramesSync(frames('pan-clean', 60), { core });
    expect(report.verdict).toBe('pass');
    expect(report.windows).toHaveLength(0);
    expect(report.totalFlashesDetected).toBe(0);
    expect(report.durationSec).toBeCloseTo(10, 2);
  });

  it('localizes the 30% strobe in the peak heatmap and reports its area', async () => {
    const core = await loadCore();
    const report = auditVideoFramesSync(frames('localized-30', 60), { core });
    expect(report.windows.length).toBeGreaterThan(0);
    const w = report.windows[0];
    // 390 quadrant tiles = 30.1%; the drifting calm orb may add a coincident tile.
    expect(w.maxAreaPct).toBeGreaterThanOrEqual(30.0);
    expect(w.maxAreaPct).toBeLessThan(31);
    for (let i = 0; i < TILES; i += 1) {
      const inside = i % 48 < 26 && Math.floor(i / 48) < 15;
      expect(w.peakHeatmap[i] > 0, `tile ${i}`).toBe(inside);
    }
  });

  it('classifies saturated red', async () => {
    const core = await loadCore();
    const report = auditVideoFramesSync(frames('red-8hz', 60), { core, preset: 'strict' });
    expect(report.preset).toBe('strict');
    expect(report.hazardKind & HAZARD_SATURATED_RED).toBe(HAZARD_SATURATED_RED);
  });

  it('supports async iteration, progress callbacks and AbortSignal cancellation', async () => {
    const core = await loadCore();
    const controller = new AbortController();
    const progress: AuditProgress[] = [];
    async function* stream() {
      for (const f of frames('strobe-8hz')) {
        if (f.timeSec >= 4) controller.abort();
        yield f;
      }
    }
    const report = await auditVideoFrames(stream(), {
      core,
      durationSec: 10,
      signal: controller.signal,
      yieldEvery: 10,
      onProgress: (p) => progress.push(p),
    });
    expect(report.aborted).toBe(true);
    expect(report.analyzedFrames).toBe(120);
    expect(progress.length).toBeGreaterThan(5);
    expect(progress.at(-1)!.fraction).toBeCloseTo(119 / 30 / 10, 3);
    expect(report.windows).toHaveLength(1);

    const full = await auditVideoFrames(frames('strobe-8hz'), { core });
    expect(full.windows).toHaveLength(2);
  });
});

describe('AuditAccumulator window merging', () => {
  const hazard = { ...safeMetrics(), hazardLevel: 2 as const, hazardKind: 1, lumFlashes1s: 5, coherentLumArea: 0.4 };
  const safe = safeMetrics();
  const heat = new Uint8Array(TILES);

  it('merges across short gaps and splits on long ones', () => {
    const acc = new AuditAccumulator('standard', 0.25);
    const fps = 50;
    for (let i = 0; i < 300; i += 1) {
      const t = i / fps;
      // violations: 0.0–0.5 s, gap of 0.1 s, 0.6–1.0 s, long gap, 3.0–3.5 s
      const violating = (t < 0.5 || (t >= 0.6 && t < 1.0) || (t >= 3.0 && t < 3.5));
      const metrics = violating ? { ...hazard, lumFlashes1s: t >= 3 ? 9 : 5, coherentLumArea: t >= 3 ? 0.8 : 0.4 } : safe;
      heat[0] = violating ? 200 : 0;
      acc.add(t, metrics, heat);
    }
    const report = acc.finish({ durationSec: 6 });
    expect(report.windows).toHaveLength(2);
    expect(report.windows[0].startSec).toBe(0);
    expect(report.windows[0].endSec).toBeCloseTo(1.0, 2);
    expect(report.windows[0].peakFlashesPerSec).toBe(5);
    expect(report.windows[1].startSec).toBe(3);
    expect(report.windows[1].peakFlashesPerSec).toBe(9);
    expect(report.windows[1].maxAreaPct).toBe(80);
    expect(report.windows[1].peakHeatmap[0]).toBe(200);
    expect(report.maxAreaPct).toBe(80);
  });

  it('ignores non-increasing times', () => {
    const acc = new AuditAccumulator();
    expect(acc.add(1, hazard, heat)).toBe(true);
    expect(acc.add(1, hazard, heat)).toBe(false);
    expect(acc.add(0.5, hazard, heat)).toBe(false);
    expect(acc.analyzedFrames).toBe(1);
  });
});

describe('formatAuditReportHtml', () => {
  it('renders a self-contained printable report with escaped metadata', async () => {
    const core = await loadCore();
    const report = auditVideoFramesSync(frames('strobe-8hz'), { core, fileName: '<script>alert(1)</script>.mp4' });
    const html = formatAuditReportHtml(report);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('FAIL');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toMatch(/<link|<script|src="http|url\(http/);
    expect(html.match(/<svg class="heat"/g)).toHaveLength(report.windows.length);
    expect(html).toContain('@media print');
    expect(html).toContain(formatTimecode(report.windows[0].startSec));

    const clean = formatAuditReportHtml(auditVideoFramesSync(frames('pan-clean'), { core }));
    expect(clean).toContain('PASS');
    expect(clean).not.toContain('<table>');

    const cancelled = formatAuditReportHtml({ ...auditVideoFramesSync([], { core }), aborted: true });
    expect(cancelled).toContain('INCOMPLETE');
    expect(cancelled).not.toContain('<div class="verdict">PASS</div>');
  });

  it('formats timecodes', () => {
    expect(formatTimecode(0)).toBe('00:00.00');
    expect(formatTimecode(65.5)).toBe('01:05.50');
  });
});

describe('formatAuditReportHtml size', () => {
  it('run-length encodes heatmaps so full-frame strobes stay compact', async () => {
    const core = await loadCore();
    const report = auditVideoFramesSync(frames('strobe-8hz'), { core });
    const html = formatAuditReportHtml(report);
    expect(html.length).toBeLessThan(30_000);
    const svg = html.match(/<svg class="heat"[\s\S]*?<\/svg>/)![0];
    expect((svg.match(/<rect /g) ?? []).length).toBeLessThanOrEqual(1 + 27 * 2);
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain('covers ≤');
  });
});

describe('auditVideoElement', () => {
  it('does not hang on frame 0 when video.currentTime is already 0 and no seeked event fires', async () => {
    vi.stubGlobal('OffscreenCanvas', MockCanvas);
    try {
      const core = await loadCore();
      const target = new EventTarget();
      let currentTime = 0;
      const seekCalls: number[] = [];
      const rgba = new Uint8ClampedArray(48 * 27 * 4).fill(128);
      const fakeVideo = Object.assign(target, {
        readyState: 2,
        duration: 0.25,
        videoWidth: 48,
        videoHeight: 27,
        muted: false,
        __rgba: rgba,
        pause: vi.fn(),
      });
      Object.defineProperty(fakeVideo, 'currentTime', {
        get() {
          return currentTime;
        },
        set(val: number) {
          seekCalls.push(val);
          // Match real browsers where setting currentTime = currentTime fires no 'seeked' event.
          if (Math.abs(val - currentTime) <= 1e-6) return;
          currentTime = val;
          queueMicrotask(() => target.dispatchEvent(new Event('seeked')));
        },
      });
      const report = await auditVideoElement(fakeVideo as unknown as HTMLVideoElement, {
        core,
        sampleFps: 10,
        seekTimeoutMs: 250,
      });
      expect(seekCalls[0]).not.toBe(0);
      expect(report.analyzedFrames).toBe(2);
      expect(report.verdict).toBe('pass');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('propagates AbortError during Infinity duration probing instead of misreporting duration', async () => {
    const core = await loadCore();
    const target = new EventTarget();
    const controller = new AbortController();
    const fakeVideo = Object.assign(target, {
      readyState: 2,
      duration: Infinity,
      videoWidth: 48,
      videoHeight: 27,
      currentTime: 0,
      muted: false,
      pause: vi.fn(),
    });
    setTimeout(() => controller.abort(), 15);
    await expect(
      auditVideoElement(fakeVideo as unknown as HTMLVideoElement, { core, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('stops cleanly on playback media error instead of hanging', async () => {
    vi.stubGlobal('OffscreenCanvas', MockCanvas);
    try {
      const core = await loadCore();
      const target = new EventTarget();
      const cancelRvfc = vi.fn();
      const fakeVideo = Object.assign(target, {
        readyState: 2,
        duration: 2,
        videoWidth: 48,
        videoHeight: 27,
        currentTime: 0,
        playbackRate: 1,
        muted: false,
        pause: vi.fn(),
        play: vi.fn(async () => {
          setTimeout(() => target.dispatchEvent(new Event('error')), 10);
        }),
        requestVideoFrameCallback: vi.fn(() => 42),
        cancelVideoFrameCallback: cancelRvfc,
      });
      await expect(
        auditVideoElement(fakeVideo as unknown as HTMLVideoElement, { core, strategy: 'playback' }),
      ).rejects.toThrow(/Media playback error/);
      expect(cancelRvfc).toHaveBeenCalledWith(42);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
