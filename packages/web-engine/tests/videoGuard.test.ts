import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VideoGuard,
  generateSyntheticFrames,
  type GuardTelemetry,
  type SyntheticScenarioId,
} from '../src/index.js';
import { MockCanvas, MockContext2D, MockVideo, MockVideoFrame } from './canvasMocks.js';
import { loadCore } from './helpers.js';

class MockAudioContext {
  static instances: MockAudioContext[] = [];
  state = 'running';
  currentTime = 0;
  destination = {};
  delay = { delayTime: { value: 0, setTargetAtTime: vi.fn((v: number) => (this.delay.delayTime.value = v)) }, connect: vi.fn() };
  createMediaElementSource = vi.fn(() => ({ connect: vi.fn() }));
  createDelay = vi.fn(() => this.delay);
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {});
  addEventListener() {}
  removeEventListener() {}
  constructor() {
    MockAudioContext.instances.push(this);
  }
}

beforeEach(() => {
  MockVideoFrame.reset();
  MockAudioContext.instances = [];
  vi.stubGlobal('OffscreenCanvas', MockCanvas);
  vi.stubGlobal('VideoFrame', MockVideoFrame);
  vi.stubGlobal('AudioContext', MockAudioContext);
});
afterEach(() => vi.unstubAllGlobals());

async function manualGuard(extra: Partial<ConstructorParameters<typeof VideoGuard>[1]> = {}) {
  const core = await loadCore();
  const canvas = new MockCanvas(1, 1);
  const telemetry: GuardTelemetry[] = [];
  let clock = 0;
  const guard = new VideoGuard(null, {
    core,
    canvas: canvas as unknown as HTMLCanvasElement,
    autoRender: false,
    now: () => clock,
    onTelemetry: (t) => telemetry.push(t),
    ...extra,
  });
  const play = (id: SyntheticScenarioId, options: { durationSec?: number; tainted?: boolean } = {}) => {
    let maxLive = 0;
    for (const f of generateSyntheticFrames(id, { fps: 60, durationSec: options.durationSec })) {
      clock = f.timestampMs;
      guard.pushFrame({ width: 48, height: 27, __rgba: f.rgba, __tainted: options.tainted } as unknown as HTMLCanvasElement, clock, f.mediaTimeSec);
      guard.renderTick(clock);
      maxLive = Math.max(maxLive, MockVideoFrame.live);
    }
    return maxLive;
  };
  return { guard, canvas, telemetry, play, setClock: (ms: number) => (clock = ms) };
}

describe('VideoGuard (manual feeding, Studio mode)', () => {
  it('analyses, delays and damps a strobe, never holding more than 64 VideoFrames', async () => {
    const { guard, canvas, telemetry, play } = await manualGuard();
    expect(guard.renderer.backend).toBe('canvas2d');
    const maxLive = play('strobe-8hz');
    expect(maxLive).toBeLessThanOrEqual(64);
    expect(maxLive).toBeGreaterThanOrEqual(24); // ≈400 ms of 60 fps frames in flight
    expect(guard.status).toBe('active');
    expect(telemetry.some((t) => t.hazardLevel === 2)).toBe(true);
    expect(Math.max(...telemetry.map((t) => t.dampingStrength))).toBe(1);
    // ~10 Hz throttling plus immediate change events over 10 s of media.
    expect(telemetry.length).toBeLessThan(200);
    expect(telemetry.at(-1)!.analysisFps).toBeCloseTo(60, 0);
    const ctx = canvas.ctx as MockContext2D;
    expect(ctx.draws.some((d) => d.alpha < 0.05)).toBe(true); // damped frames
    guard.dispose();
    expect(MockVideoFrame.live).toBe(0);
    expect(guard.status).toBe('disposed');
  });

  it('shows each frame lookaheadMs later and leaves clean content untouched', async () => {
    const { guard, canvas, play } = await manualGuard({ lookaheadMs: 400 });
    play('pan-clean', { durationSec: 1 });
    const ctx = canvas.ctx as MockContext2D;
    // 60 frames pushed over 1 s; frames older than 400 ms were displayed.
    expect(ctx.draws.length).toBeGreaterThanOrEqual(35);
    expect(ctx.draws.length).toBeLessThanOrEqual(37);
    expect(ctx.draws.every((d) => d.alpha === 1 && d.filter === 'none')).toBe(true);
    const first = [...generateSyntheticFrames('pan-clean', { fps: 60, durationSec: 0.05 })][0];
    expect(Array.from(ctx.draws[0].pixels!)).toEqual(Array.from(first.rgba));
    expect(guard.getTelemetry().dampingStrength).toBe(0);
    guard.dispose();
    expect(MockVideoFrame.live).toBe(0);
  });

  it('delays the audio by the lookahead once frames read back cleanly', async () => {
    const media = { currentSrc: '', src: '', crossOrigin: null } as unknown as HTMLMediaElement;
    const { guard, play } = await manualGuard({ audioMedia: media, lookaheadMs: 450 });
    expect(MockAudioContext.instances).toHaveLength(0);
    play('strobe-8hz', { durationSec: 0.1 });
    expect(MockAudioContext.instances).toHaveLength(1);
    const ctx = MockAudioContext.instances[0];
    expect(ctx.delay.delayTime.value).toBeCloseTo(0.45, 9);
    expect(guard.getTelemetry().audio).toBe('synced');
    guard.setLookaheadMs(600);
    expect(ctx.delay.delayTime.value).toBeCloseTo(0.6, 9);
    guard.setEnabled(false);
    expect(ctx.delay.delayTime.value).toBe(0);
    expect(guard.getTelemetry().audio).toBe('bypassed');
    guard.setEnabled(true);
    expect(ctx.delay.delayTime.value).toBeCloseTo(0.6, 9);
    guard.dispose();
    expect(ctx.delay.delayTime.value).toBe(0);
    expect(ctx.createMediaElementSource).toHaveBeenCalledTimes(1);
  });

  it('reports cors-blocked for tainted sources without binding audio or crashing', async () => {
    const media = { currentSrc: '', src: '', crossOrigin: null } as unknown as HTMLMediaElement;
    const { guard, telemetry, play } = await manualGuard({ audioMedia: media });
    play('strobe-8hz', { durationSec: 0.2, tainted: true });
    expect(guard.status).toBe('cors-blocked');
    expect(telemetry.at(-1)!.status).toBe('cors-blocked');
    expect(telemetry.at(-1)!.message).toMatch(/cross-origin/);
    expect(MockVideoFrame.live).toBe(0);
    expect(MockAudioContext.instances).toHaveLength(0);
    guard.dispose();
  });

  it('setEnabled(false) releases every buffered frame and reports disabled', async () => {
    const { guard, play } = await manualGuard();
    play('strobe-8hz', { durationSec: 0.3 });
    expect(MockVideoFrame.live).toBeGreaterThan(0);
    guard.setEnabled(false);
    expect(MockVideoFrame.live).toBe(0);
    expect(guard.status).toBe('disabled');
    expect(guard.getTelemetry().queueDepth).toBe(0);
    expect(guard.pushFrame({ width: 48, height: 27 } as unknown as HTMLCanvasElement, 10_000)).toBe(false);
    guard.setEnabled(true);
    expect(guard.status).toBe('idle');
    guard.setMode('blackout');
    guard.setPreset('strict');
    expect(guard.getTelemetry()).toMatchObject({ mode: 'blackout', preset: 'strict', enabled: true });
    guard.dispose();
  });

  it('falls back to pooled canvas snapshots when VideoFrame is unavailable', async () => {
    vi.stubGlobal('VideoFrame', undefined);
    const { guard, canvas, play } = await manualGuard();
    const before = MockCanvas.created;
    play('strobe-8hz', { durationSec: 2 });
    const ctx = canvas.ctx as MockContext2D;
    expect(ctx.draws.length).toBeGreaterThan(50);
    // The pool recycles canvases instead of allocating one per frame.
    expect(MockCanvas.created - before).toBeLessThanOrEqual(40);
    guard.dispose();
  });
});

describe('VideoGuard (attached to a <video>)', () => {
  async function attached(video: MockVideo) {
    const core = await loadCore();
    const canvas = new MockCanvas(1, 1);
    const telemetry: GuardTelemetry[] = [];
    const guard = new VideoGuard(video as unknown as HTMLVideoElement, {
      core,
      canvas: canvas as unknown as HTMLCanvasElement,
      autoRender: false,
      now: () => 0,
      onTelemetry: (t) => telemetry.push(t),
    });
    return { guard, canvas, telemetry };
  }

  it('captures through requestVideoFrameCallback and flushes on seek', async () => {
    const video = new MockVideo();
    const { guard } = await attached(video);
    expect(video.pendingCallbacks).toBe(1);
    const frames = [...generateSyntheticFrames('strobe-8hz', { fps: 60, durationSec: 0.3 })];
    for (const f of frames) video.present(f.rgba, 1000 + f.timestampMs, f.mediaTimeSec);
    expect(guard.status).toBe('active');
    expect(MockVideoFrame.live).toBe(frames.length);
    expect(guard.metrics?.frameCount).toBe(frames.length);
    video.dispatchEvent(new Event('seeking'));
    expect(MockVideoFrame.live).toBe(0);
    expect(guard.getTelemetry().queueDepth).toBe(0);
    video.dispatchEvent(new Event('pause'));
    expect(guard.status).toBe('paused');
    video.dispatchEvent(new Event('play'));
    expect(guard.status).toBe('active');
    guard.dispose();
    expect(video.pendingCallbacks).toBe(0);
    // Listeners are gone: events after dispose are ignored.
    video.dispatchEvent(new Event('pause'));
    expect(guard.status).toBe('disposed');
  });

  it('reports drm-blocked when an EME-protected video reads back blank without binding audio', async () => {
    const video = new MockVideo();
    video.mediaKeys = {};
    const { guard, canvas, telemetry } = await attached(video);
    const black = new Uint8ClampedArray(48 * 27 * 4);
    for (let i = 0; i < 40; i += 1) {
      video.present(black, 1000 + i * 16, i / 60);
      guard.renderTick(1000 + i * 16 + 500);
    }
    expect(guard.status).toBe('drm-blocked');
    expect(telemetry.at(-1)!.status).toBe('drm-blocked');
    expect(MockVideoFrame.live).toBe(0);
    expect(MockAudioContext.instances).toHaveLength(0); // never hijacked DRM audio
    expect((canvas.ctx as MockContext2D).draws).toHaveLength(0); // never rendered blank frames
    expect(video.pendingCallbacks).toBe(0); // capture loop stopped
    // A new source (e.g. ad → content) clears the block.
    video.mediaKeys = null;
    video.dispatchEvent(new Event('emptied'));
    expect(guard.status).toBe('idle');
    expect(video.pendingCallbacks).toBe(1);
    guard.dispose();
  });

  it('does not falsely trigger drm-blocked on black fades after a readable EME frame (Clear Key)', async () => {
    const video = new MockVideo();
    video.mediaKeys = {};
    const { guard } = await attached(video);
    const bright = new Uint8ClampedArray(48 * 27 * 4).fill(200);
    const black = new Uint8ClampedArray(48 * 27 * 4);
    video.present(bright, 1000, 0);
    expect(guard.status).toBe('active');
    for (let i = 1; i <= 40; i += 1) {
      video.present(black, 1000 + i * 16, i / 60);
    }
    expect(guard.status).toBe('active');
    guard.dispose();
  });

  it('stops autoRender RAF loop when blocked and marks audio unavailable on CORS taint', async () => {
    const rafs = new Map<number, (now: number) => void>();
    let nextId = 1;
    vi.stubGlobal('requestAnimationFrame', (cb: (now: number) => void) => {
      const id = nextId++;
      rafs.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafs.delete(id);
    });
    const core = await loadCore();
    const video = new MockVideo();
    const canvas = new MockCanvas(1, 1);
    const guard = new VideoGuard(video as unknown as HTMLVideoElement, {
      core,
      canvas: canvas as unknown as HTMLCanvasElement,
      autoRender: true,
      now: () => 0,
    });
    expect(rafs.size).toBe(1);
    // Clean first frame binds audio, then source switches to tainted cross-origin.
    video.present(new Uint8ClampedArray(48 * 27 * 4).fill(128), 100, 0);
    expect(guard.getTelemetry().audio).toBe('synced');
    video.__tainted = true;
    video.present(new Uint8ClampedArray(48 * 27 * 4).fill(128), 200, 0.1);
    expect(guard.status).toBe('cors-blocked');
    expect(guard.getTelemetry().audio).toBe('unavailable');
    expect(rafs.size).toBe(0); // RAF stopped when blocked
    guard.dispose();
  });

  it('reports cors-blocked for a tainted video', async () => {
    const video = new MockVideo();
    video.__tainted = true;
    const { guard } = await attached(video);
    video.present(new Uint8ClampedArray(48 * 27 * 4).fill(128), 1000, 0);
    expect(guard.status).toBe('cors-blocked');
    guard.dispose();
  });
});
