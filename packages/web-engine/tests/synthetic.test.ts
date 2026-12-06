import { describe, expect, it, vi } from 'vitest';
import {
  HAZARD_LUMINANCE,
  HAZARD_SATURATED_RED,
  INPUT_LEN,
  SYNTHETIC_SCENARIOS,
  SYNTHETIC_SCENARIO_IDS,
  drawSyntheticFrame,
  generateSyntheticFrames,
  renderSyntheticRgba,
  syntheticMarkerTimes,
  synthesizeMarkerPcm,
  type SyntheticScenarioId,
} from '../src/index.js';
import { loadCore } from './helpers.js';

async function analyze(id: SyntheticScenarioId, options: { playbackRate?: number; supersample?: number } = {}) {
  const core = await loadCore();
  let hazardFrames = 0;
  let kind = 0;
  let peak = 0;
  let total = 0;
  for (const f of generateSyntheticFrames(id, { fps: 60, ...options })) {
    const { metrics } = core.analyzeFrame(f.rgba, f.timestampMs);
    if (metrics.hazardLevel === 2) {
      hazardFrames += 1;
      kind |= metrics.hazardKind;
    }
    peak = Math.max(peak, metrics.lumFlashes1s, metrics.redFlashes1s);
    total = metrics.totalFlashesDetected;
  }
  return { hazardFrames, kind, peak, total };
}

describe('synthetic scenarios', () => {
  it('defines the 6 ground-truth scenarios', () => {
    expect(SYNTHETIC_SCENARIO_IDS).toEqual([
      'strobe-8hz',
      'red-8hz',
      'sine-10hz',
      'localized-30',
      'pan-clean',
      'slow-pulse',
    ]);
    for (const id of SYNTHETIC_SCENARIO_IDS) expect(SYNTHETIC_SCENARIOS[id].id).toBe(id);
  });

  it('rasterizes 48×27 RGBA frames with calm intros and strobing bursts', () => {
    const calm = renderSyntheticRgba('strobe-8hz', 1.0);
    expect(calm).toHaveLength(INPUT_LEN);
    expect(calm.every((v, i) => i % 4 !== 3 || v === 255)).toBe(true);
    expect(calm[0]).toBeLessThan(100);
    const on = renderSyntheticRgba('strobe-8hz', 2.5);
    const off = renderSyntheticRgba('strobe-8hz', 2.5 + 1 / 16);
    expect(on.slice(0, 3)).toEqual(new Uint8ClampedArray([255, 255, 255]));
    expect(off.slice(0, 3)).toEqual(new Uint8ClampedArray([0, 0, 0]));
    // Looping
    expect(renderSyntheticRgba('strobe-8hz', 12.5)).toEqual(on);
  });

  it('confines the localized strobe to 390 tiles (30.1%)', () => {
    const frame = renderSyntheticRgba('localized-30', 2.5);
    let white = 0;
    for (let i = 0; i < INPUT_LEN; i += 4) if (frame[i] === 255 && frame[i + 1] === 255) white += 1;
    expect(white).toBe(390);
  });

  it('scales wall-clock timestamps by playback rate', () => {
    const it2 = generateSyntheticFrames('slow-pulse', { fps: 60, playbackRate: 2, durationSec: 1 });
    const frames = [...it2];
    expect(frames).toHaveLength(60);
    expect(frames[30].mediaTimeSec).toBeCloseTo(0.5, 9);
    expect(frames[30].timestampMs).toBeCloseTo(250, 9);
  });

  it.each([1, 4])('strobes trigger safeview-core.wasm and the pan does not (supersample %d×)', async (supersample) => {
    const strobe = await analyze('strobe-8hz', { supersample });
    expect(strobe.hazardFrames).toBeGreaterThan(0);
    expect(strobe.kind).toBe(HAZARD_LUMINANCE);
    expect(strobe.peak).toBe(8);

    const red = await analyze('red-8hz', { supersample });
    expect(red.kind).toBe(HAZARD_SATURATED_RED);

    const sine = await analyze('sine-10hz', { supersample });
    expect(sine.kind).toBe(HAZARD_LUMINANCE);
    expect(sine.peak).toBe(10);

    const local = await analyze('localized-30', { supersample });
    expect(local.kind).toBe(HAZARD_LUMINANCE);

    const pan = await analyze('pan-clean', { supersample });
    expect(pan.hazardFrames).toBe(0);
    expect(pan.total).toBe(0);
  });

  it('slow-pulse is safe at 1× and hazardous at 2×', async () => {
    const normal = await analyze('slow-pulse');
    expect(normal.hazardFrames).toBe(0);
    expect(normal.peak).toBeLessThan(4);
    const fast = await analyze('slow-pulse', { playbackRate: 2 });
    expect(fast.hazardFrames).toBeGreaterThan(0);
    expect(fast.peak).toBeGreaterThanOrEqual(4);
  });

  it('emits audio markers at flash onsets', () => {
    const times = syntheticMarkerTimes('strobe-8hz');
    expect(times).toHaveLength(20 + 12);
    expect(times[0]).toBe(2.5);
    expect(times[1]).toBeCloseTo(2.625, 6);
    expect(syntheticMarkerTimes('pan-clean')).toEqual([]);
    const pcm = synthesizeMarkerPcm('strobe-8hz', 8000, { gain: 0.5 });
    expect(pcm).toHaveLength(80_000);
    const at = Math.round(2.5 * 8000);
    expect(Math.max(...pcm.slice(at, at + 144).map(Math.abs))).toBeGreaterThan(0.1);
    expect(Math.max(...pcm.map(Math.abs))).toBeLessThanOrEqual(0.5);
    expect(pcm.slice(0, at).every((v) => v === 0)).toBe(true);
  });

  it('draws frames onto a 2D canvas context', () => {
    const calls: string[] = [];
    const ctx = {
      save: vi.fn(),
      restore: vi.fn(),
      fillRect: vi.fn(() => calls.push('fillRect')),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(() => calls.push('fill')),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      fillStyle: '',
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
    } as unknown as CanvasRenderingContext2D;
    drawSyntheticFrame(ctx, 'strobe-8hz', 2.5, 1280, 720);
    expect((ctx as unknown as { fillStyle: string }).fillStyle).toBe('rgb(255,255,255)');
    drawSyntheticFrame(ctx, 'pan-clean', 1, 1280, 720);
    expect(calls.filter((c) => c === 'fillRect').length).toBeGreaterThan(40);
    drawSyntheticFrame(ctx, 'localized-30', 1, 1280, 720);
    expect(calls).toContain('fill');
  });
});
