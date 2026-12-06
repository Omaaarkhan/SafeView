import { describe, expect, it } from 'vitest';
import {
  HAZARD_LUMINANCE,
  HAZARD_SATURATED_RED,
  INPUT_LEN,
  TILES,
  defaultWasmUrl,
  hazardKindNames,
  hazardLevelName,
  loadSafeViewCore,
  maxLumaSlew,
  type FrameMetrics,
  type SafeViewCore,
} from '../src/index.js';
import { WASM_BYTES, high, loadCore, quadrantFrame, solidFrame } from './helpers.js';

const METRIC_KEYS: (keyof FrameMetrics)[] = [
  'meanLuma',
  'maxLumaDelta',
  'lumFlashes1s',
  'redFlashes1s',
  'coherentLumArea',
  'coherentRedArea',
  'riskScore',
  'hazardLevel',
  'hazardKind',
  'dampingStrength',
  'redDesatStrength',
  'dimFactor',
  'maxLumaSlew',
  'totalFlashesDetected',
  'totalHazardsMitigated',
  'frameCount',
];

/** Runs `frameAt(ms)` for 3 s at 60 fps (a Rust benchmark case) and collects peaks. */
function runCase(core: SafeViewCore, frameAt: (ms: number) => Uint8Array, seconds = 3, fps = 60) {
  let peak = 0;
  let kind = 0;
  let hazardFrames = 0;
  let last: FrameMetrics | null = null;
  for (let i = 0; i < seconds * fps; i += 1) {
    const ms = (i * 1000) / fps;
    const { metrics } = core.analyzeFrame(frameAt(ms), ms);
    peak = Math.max(peak, metrics.lumFlashes1s, metrics.redFlashes1s);
    if (metrics.hazardLevel === 2) {
      hazardFrames += 1;
      kind |= metrics.hazardKind;
    }
    last = metrics;
  }
  return { peak, kind, hazardFrames, last: last!, flashes: last!.totalFlashesDetected };
}

const WHITE = solidFrame([255, 255, 255]);
const BLACK = solidFrame([0, 0, 0]);
const square = (hz: number) => (ms: number) => (high(hz, ms) ? WHITE : BLACK);

describe('loadSafeViewCore', () => {
  it('instantiates from raw bytes and exposes the 13-function ABI', async () => {
    const core = await loadCore();
    const functions = Object.entries(core.exports).filter(([, v]) => typeof v === 'function');
    expect(functions.map(([k]) => k).sort()).toHaveLength(13);
    expect(core.exports.memory).toBeInstanceOf(WebAssembly.Memory);
    expect(core.gridWidth).toBe(48);
    expect(core.gridHeight).toBe(27);
    expect(core.inputBytes).toBe(INPUT_LEN);
    expect(core.inputBytes).toBe(5184);
    expect(core.heatmapLength).toBe(TILES);
    expect(core.metricsLength).toBe(16);
  });

  it('loads from the default package asset URL (file: in Node)', async () => {
    expect(defaultWasmUrl().pathname.endsWith('/assets/safeview-core.wasm')).toBe(true);
    const core = await loadSafeViewCore();
    expect(core.gridWidth).toBe(48);
  });

  it('loads from an explicit URL through a custom fetch (MV3 chrome.runtime.getURL style)', async () => {
    const requested: string[] = [];
    const core = await loadSafeViewCore({
      url: 'chrome-extension://abc/safeview-core.wasm',
      fetch: async (input) => {
        requested.push(String(input));
        // Wrong MIME type on purpose: must fall back from instantiateStreaming to bytes.
        return new Response(WASM_BYTES, { headers: { 'content-type': 'application/octet-stream' } });
      },
    });
    expect(requested).toEqual(['chrome-extension://abc/safeview-core.wasm']);
    expect(core.inputBytes).toBe(5184);
  });

  it('loads from a precompiled module, with independent state per instance', async () => {
    const module = await WebAssembly.compile(WASM_BYTES);
    const a = await loadSafeViewCore({ module });
    const b = await loadSafeViewCore({ module, preset: 'strict' });
    expect(a.preset).toBe('standard');
    expect(b.preset).toBe('strict');
    a.analyzeFrame(WHITE, 0);
    expect(a.metrics().frameCount).toBe(1);
    expect(b.metrics().frameCount).toBe(0);
  });

  it('surfaces HTTP failures', async () => {
    await expect(
      loadSafeViewCore({ url: 'https://x.test/missing.wasm', fetch: async () => new Response('', { status: 404 }) }),
    ).rejects.toThrow(/404/);
  });
});

describe('SafeViewCore', () => {
  it('starts with Metrics::SAFE', async () => {
    const core = await loadCore();
    const m = core.metrics();
    expect(Object.keys(m).sort()).toEqual([...METRIC_KEYS].sort());
    expect(m.hazardLevel).toBe(0);
    expect(m.dimFactor).toBe(1);
    expect(m.maxLumaSlew).toBe(1);
    expect(m.frameCount).toBe(0);
  });

  it('decodes all 16 metrics for an 8 Hz strobe (Rust benchmark parity: 23 flashes, peak 8)', async () => {
    const core = await loadCore();
    const { peak, kind, flashes, last, hazardFrames } = runCase(core, square(8));
    expect(flashes).toBe(23);
    expect(peak).toBe(8);
    expect(kind).toBe(HAZARD_LUMINANCE);
    expect(hazardFrames).toBeGreaterThan(100);
    for (const key of METRIC_KEYS) expect(Number.isFinite(last[key]), key).toBe(true);
    expect(last.frameCount).toBe(180);
    expect(last.hazardLevel).toBe(2);
    expect(last.riskScore).toBe(1);
    expect(last.lumFlashes1s).toBeGreaterThanOrEqual(4);
    expect(last.redFlashes1s).toBe(0);
    expect(last.coherentLumArea).toBeGreaterThanOrEqual(0);
    expect(last.coherentLumArea).toBeLessThanOrEqual(1);
    expect(last.totalHazardsMitigated).toBe(1);
    expect(last.dampingStrength).toBe(1);
    expect(last.dimFactor).toBeCloseTo(1 - last.dampingStrength, 6);
    expect(last.maxLumaSlew).toBeCloseTo(maxLumaSlew(last.dampingStrength), 6);
    expect(last.meanLuma).toBeGreaterThanOrEqual(0);
    expect(last.maxLumaDelta).toBeLessThanOrEqual(1);
    expect(hazardKindNames(last.hazardKind)).toEqual(['luminance']);
    expect(hazardLevelName(last.hazardLevel)).toBe('hazard');
  });

  it('detects isoluminant red/cyan as a saturated-red hazard (23 flashes, peak 8)', async () => {
    const core = await loadCore();
    const red = solidFrame([255, 0, 0]);
    const cyan = solidFrame([0, 142, 142]);
    const result = runCase(core, (ms) => (high(8, ms) ? red : cyan));
    expect(result.kind).toBe(HAZARD_SATURATED_RED);
    expect(result.flashes).toBe(23);
    expect(result.peak).toBe(8);
    expect(result.last.redDesatStrength).toBeGreaterThan(0.9);
  });

  it('keeps slow pulses and checkerboard-like content safe', async () => {
    const core = await loadCore();
    const slow = runCase(core, square(2.5));
    expect(slow.peak).toBe(3);
    expect(slow.flashes).toBe(7);
    expect(slow.hazardFrames).toBe(0);
  });

  it('returns a zero-copy 48×27 heatmap localized to the flashing region', async () => {
    const core = await loadCore();
    let hottest: Uint8Array | null = null;
    for (let i = 0; i < 60; i += 1) {
      const ms = (i * 1000) / 60;
      const { heatmap } = core.analyzeFrame(quadrantFrame(high(8, ms)), ms);
      expect(heatmap.length).toBe(TILES);
      expect(heatmap.buffer).toBe(core.exports.memory.buffer);
      if (heatmap.some((v) => v === 255)) hottest = heatmap.slice();
    }
    expect(hottest).not.toBeNull();
    for (let i = 0; i < TILES; i += 1) {
      const inside = i % 48 < 26 && Math.floor(i / 48) < 15;
      if (!inside) expect(hottest![i]).toBe(0);
    }
    expect(hottest![0]).toBe(255);
  });

  it('switches presets: 2.5 Hz (3 flashes/s) is safe under standard but a hazard under strict', async () => {
    const core = await loadCore();
    expect(runCase(core, square(2.5)).hazardFrames).toBe(0);
    core.reset();
    core.setPreset('strict');
    expect(core.preset).toBe('strict');
    const strict = runCase(core, square(2.5));
    expect(strict.hazardFrames).toBeGreaterThan(0);
    expect(strict.kind).toBe(HAZARD_LUMINANCE);
  });

  it('flushCut clears temporal state but preserves session counters', async () => {
    const core = await loadCore();
    const before = runCase(core, square(8)).last;
    core.flushCut();
    const after = core.metrics();
    expect(after.hazardLevel).toBe(0);
    expect(after.lumFlashes1s).toBe(0);
    expect(after.dampingStrength).toBe(0);
    expect(after.dimFactor).toBe(1);
    expect(after.frameCount).toBe(before.frameCount);
    expect(after.totalFlashesDetected).toBe(before.totalFlashesDetected);
    expect(after.totalHazardsMitigated).toBe(before.totalHazardsMitigated);
    expect(core.heatmap().every((v) => v === 0)).toBe(true);
    // A new timebase may restart at 0 ms after a cut.
    core.analyzeFrame(WHITE, 0);
    expect(core.metrics().frameCount).toBe(before.frameCount + 1);
    core.reset();
    expect(core.metrics().frameCount).toBe(0);
    expect(core.metrics().totalFlashesDetected).toBe(0);
  });

  it('ignores non-increasing / non-finite timestamps and rejects wrong buffer sizes', async () => {
    const core = await loadCore();
    core.analyzeFrame(WHITE, 100);
    core.analyzeFrame(BLACK, 100);
    core.analyzeFrame(BLACK, 50);
    core.analyzeFrame(BLACK, Number.NaN);
    expect(core.metrics().frameCount).toBe(1);
    expect(() => core.analyzeFrame(new Uint8Array(10), 200)).toThrow(RangeError);
  });

  it('re-creates views after WebAssembly memory growth detaches the buffer', async () => {
    const core = await loadCore();
    core.analyzeFrame(WHITE, 0);
    const oldBuffer = core.exports.memory.buffer;
    core.exports.memory.grow(1);
    expect(oldBuffer.byteLength).toBe(0); // detached
    const { metrics, heatmap } = core.analyzeFrame(BLACK, 16);
    expect(metrics.frameCount).toBe(2);
    expect(heatmap.buffer).toBe(core.exports.memory.buffer);
    expect(core.input().byteLength).toBe(INPUT_LEN);
  });

  it('setLookaheadMs raises the projected risk of a building flash sequence', async () => {
    const run = async (lookahead: number) => {
      const core = await loadCore();
      core.setLookaheadMs(lookahead);
      let maxRisk = 0;
      // Only the first ~2.5 flashes: building risk, not yet a confirmed hazard.
      for (let i = 0; i < 18; i += 1) {
        const ms = (i * 1000) / 60;
        maxRisk = Math.max(maxRisk, core.analyzeFrame(high(8, ms) ? WHITE : BLACK, ms).metrics.riskScore);
      }
      return { maxRisk, lookahead: core.lookaheadMs };
    };
    const none = await run(0);
    const ahead = await run(400);
    expect(ahead.lookahead).toBe(400);
    expect(ahead.maxRisk).toBeGreaterThan(none.maxRisk);
  });
});
