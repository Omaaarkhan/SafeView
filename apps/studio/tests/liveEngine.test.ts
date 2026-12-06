import { GRID_W, TILES } from '@safeview/web-engine';
import { afterEach, describe, expect, it } from 'vitest';
import { createCore } from '../src/lib/core';
import { LiveEngine, SERIES_HZ, type LiveSettings } from '../src/lib/liveEngine';

const FRAME_MS = 1000 / 60;
const engines: LiveEngine[] = [];

async function makeEngine(settings: Partial<LiveSettings> = {}): Promise<LiveEngine> {
  const rawCanvas = document.createElement('canvas');
  const outputCanvas = document.createElement('canvas');
  const [guardCore, proofCore] = await Promise.all([createCore('standard'), createCore('standard')]);
  const engine = new LiveEngine({ rawCanvas, outputCanvas, guardCore, proofCore, settings: { playing: true, ...settings } });
  engines.push(engine);
  return engine;
}

/** Steps the engine at 60 fps for `ms` of playing time. */
function run(engine: LiveEngine, ms: number): void {
  const frames = Math.round(ms / FRAME_MS);
  for (let i = 0; i < frames; i += 1) engine.step(FRAME_MS);
}

afterEach(() => {
  while (engines.length) engines.pop()?.dispose();
});

describe('LiveEngine closed loop (real WASM cores, Canvas-2D renderer path)', () => {
  it('8 Hz strobe: raw is a hazard, the guarded output re-analyses as safe', async () => {
    const engine = await makeEngine({ scenario: 'strobe-8hz', mode: 'smart-damp' });
    run(engine, 4400); // inside the 2.5–5.0 s burst (displayed time ≈ 4.0 s)
    const snap = engine.snapshot();
    expect(snap.raw.rate).toBeGreaterThanOrEqual(7);
    expect(snap.raw.hazardLevel).toBe(2);
    expect(snap.guarded.hazardLevel).toBeLessThan(2);
    expect(snap.guarded.rate).toBeLessThanOrEqual(3);
    expect(snap.dampingStrength).toBeGreaterThan(0.9);
    expect(snap.badge.label).toBe('FLASH DAMPED · LUMINANCE');
  });

  it('Off (passthrough) lets the hazard through, so the proof core sees it', async () => {
    const engine = await makeEngine({ scenario: 'strobe-8hz', mode: 'passthrough' });
    run(engine, 4400);
    const snap = engine.snapshot();
    expect(snap.guarded.hazardLevel).toBe(2);
    expect(snap.guarded.rate).toBeGreaterThanOrEqual(7);
    expect(snap.badge).toEqual({ label: 'UNGUARDED · HAZARD PASSING', tone: 'hazard' });
  });

  it.each(['soft-dim', 'blackout'] as const)('%s also neutralises the strobe', async (mode) => {
    const engine = await makeEngine({ scenario: 'strobe-8hz', mode });
    run(engine, 4400);
    const snap = engine.snapshot();
    expect(snap.raw.hazardLevel).toBe(2);
    expect(snap.guarded.hazardLevel).toBeLessThan(2);
  });

  it('isoluminant red/cyan is flagged as a saturated-red hazard', async () => {
    const engine = await makeEngine({ scenario: 'red-8hz' });
    run(engine, 4400);
    const snap = engine.snapshot();
    expect(snap.raw.hazardKind & 2).toBe(2);
    expect(snap.guarded.hazardLevel).toBeLessThan(2);
    expect(snap.badge.label).toBe('FLASH DAMPED · RED');
  });

  it('checkerboard pan never triggers the guard', async () => {
    const engine = await makeEngine({ scenario: 'pan-clean' });
    run(engine, 4000);
    const snap = engine.snapshot();
    expect(snap.peakRaw).toBe(0);
    expect(snap.raw.hazardLevel).toBe(0);
    expect(snap.dampingStrength).toBe(0);
    expect(snap.badge.label).toBe('SAFE');
  });

  it('localized quadrant heatmap lights up only the top-left 26×15 tiles', async () => {
    const engine = await makeEngine({ scenario: 'localized-30', heatmap: true });
    run(engine, 4000);
    const heat = engine.guard.heatmap;
    expect(heat.length).toBe(TILES);
    let inside = 0;
    let outside = 0;
    for (let i = 0; i < TILES; i += 1) {
      const x = i % GRID_W;
      const y = Math.floor(i / GRID_W);
      if (x < 26 && y < 15) inside = Math.max(inside, heat[i]);
      else outside = Math.max(outside, heat[i]);
    }
    expect(inside).toBeGreaterThan(0);
    expect(outside).toBe(0);
  });
});

describe('LiveEngine controls', () => {
  it('speed toggle: 2× advances media time twice as fast', async () => {
    const engine = await makeEngine({ scenario: 'pan-clean', speed: 1 });
    run(engine, 1000);
    expect(engine.liveMediaSec).toBeCloseTo(1, 1);
    engine.update({ speed: 2 });
    run(engine, 1000);
    expect(engine.liveMediaSec).toBeCloseTo(3, 1);
    expect(engine.currentSettings.speed).toBe(2);
  });

  it('2.2 Hz slow pulse is safe at 1× and caught + damped at 2×', async () => {
    const slow = await makeEngine({ scenario: 'slow-pulse', speed: 1 });
    run(slow, 7000); // media 2.5–7 s of the 2.5–8.5 s burst
    expect(slow.snapshot().peakRaw).toBeLessThanOrEqual(3);
    expect(slow.snapshot().raw.hazardLevel).toBeLessThan(2);

    const fast = await makeEngine({ scenario: 'slow-pulse', speed: 2 });
    run(fast, 3000); // media ≈ 5.2 s displayed, 4.4 flashes/s wall-clock
    const snap = fast.snapshot();
    expect(snap.raw.hazardLevel).toBe(2);
    expect(snap.raw.rate).toBeGreaterThanOrEqual(4);
    expect(snap.guarded.hazardLevel).toBeLessThan(2);
  });

  it('scenario switching restarts the loop and clears telemetry', async () => {
    const engine = await makeEngine({ scenario: 'strobe-8hz' });
    run(engine, 2000);
    expect(engine.snapshot().series.rawLuma.length).toBeGreaterThan(SERIES_HZ);
    engine.update({ scenario: 'pan-clean' });
    expect(engine.liveMediaSec).toBe(0);
    const snap = engine.snapshot();
    expect(snap.settings.scenario).toBe('pan-clean');
    expect(snap.series.rawLuma.length).toBe(0);
    expect(snap.peakRaw).toBe(0);
    run(engine, 500);
    expect(engine.liveMediaSec).toBeCloseTo(0.5, 1);
  });

  it('mode, preset and lookahead propagate to the VideoGuard', async () => {
    const engine = await makeEngine();
    engine.update({ mode: 'blackout', preset: 'strict', lookaheadMs: 520 });
    let t = engine.guard.getTelemetry();
    expect(t.mode).toBe('blackout');
    expect(t.preset).toBe('strict');
    expect(t.lookaheadMs).toBe(525); // snapped to the 25 ms slider step
    expect(engine.proofCore.preset).toBe('strict');

    engine.update({ lookaheadMs: 5000 });
    t = engine.guard.getTelemetry();
    expect(t.lookaheadMs).toBe(600); // studio ceiling
    engine.update({ lookaheadMs: 10 });
    expect(engine.guard.getTelemetry().lookaheadMs).toBe(250); // studio floor
  });

  it('pausing freezes the virtual clock and media time', async () => {
    const engine = await makeEngine();
    run(engine, 500);
    engine.update({ playing: false });
    const clock = engine.clock;
    const media = engine.liveMediaSec;
    run(engine, 1000);
    expect(engine.clock).toBe(clock);
    expect(engine.liveMediaSec).toBe(media);
    engine.update({ playing: true });
    run(engine, 100);
    expect(engine.clock).toBeGreaterThan(clock);
  });

  it('restart() rewinds to t = 0 without changing settings', async () => {
    const engine = await makeEngine({ scenario: 'sine-10hz', mode: 'soft-dim' });
    run(engine, 1500);
    engine.restart();
    expect(engine.liveMediaSec).toBe(0);
    expect(engine.currentSettings).toMatchObject({ scenario: 'sine-10hz', mode: 'soft-dim' });
    expect(engine.snapshot().proofStatus).toBe('warming');
  });

  it('tracks proofStatus explicitly (warming → live → unavailable/stale on readback failure)', async () => {
    const engine = await makeEngine({ scenario: 'strobe-8hz' });
    expect(engine.snapshot().proofStatus).toBe('warming');
    run(engine, 600);
    expect(engine.snapshot().proofStatus).toBe('live');

    // A render exception puts VideoGuard into 'error'; proofStatus must switch to unavailable, never stay live.
    engine.guard.renderer.render = () => {
      throw new Error('simulated GPU failure');
    };
    run(engine, 100);
    expect(engine.guard.status).toBe('error');
    const afterError = engine.snapshot();
    expect(afterError.proofStatus).toBe('unavailable');
    expect(Number.isNaN(afterError.series.outRate.at(-1)!)).toBe(true);
    expect(Number.isNaN(afterError.series.outLuma.at(-1)!)).toBe(true);

    // Simulate a canvas with no available renderer backend: proofStatus must be unavailable, never safe.
    const rawCanvas = document.createElement('canvas');
    const deadCanvas = {
      width: 640,
      height: 360,
      getContext: () => null,
      addEventListener() {},
      removeEventListener() {},
    } as unknown as HTMLCanvasElement;
    const [guardCore, proofCore] = await Promise.all([createCore('standard'), createCore('standard')]);
    const deadEngine = new LiveEngine({
      rawCanvas,
      outputCanvas: deadCanvas,
      guardCore,
      proofCore,
      settings: { playing: true },
    });
    engines.push(deadEngine);
    expect(deadEngine.snapshot().backend).toBe('none');
    expect(deadEngine.snapshot().proofStatus).toBe('unavailable');
    run(deadEngine, 600);
    expect(deadEngine.snapshot().proofStatus).toBe('unavailable');
  });

  it('pauses MarkerAudio on stop() when switching tabs', async () => {
    const engine = await makeEngine({ scenario: 'strobe-8hz' });
    let stopped = 0;
    const fakeCtx = {
      state: 'running',
      currentTime: 0,
      sampleRate: 44100,
      destination: {},
      resume: async () => {},
      close: async () => {},
      createDelay: () => ({ delayTime: { value: 0, setTargetAtTime: () => {} }, connect: (x: unknown) => x }),
      createGain: () => ({ gain: { value: 1 }, connect: (x: unknown) => x }),
      createBuffer: (_ch: number, len: number) => ({ getChannelData: () => new Float32Array(len) }),
      createBufferSource: () => ({
        buffer: null,
        loop: false,
        playbackRate: { value: 1 },
        connect: () => {},
        disconnect: () => {},
        start: () => {},
        stop: () => {
          stopped += 1;
        },
      }),
    } as unknown as AudioContext;
    await engine.enableAudio(() => fakeCtx);
    engine.stop();
    expect(stopped).toBeGreaterThanOrEqual(1);
  });
});
