import { describe, expect, it } from 'vitest';
import {
  ATTACK_MS,
  INPUT_LEN,
  LookaheadQueue,
  RELEASE_MS,
  SYNTHETIC_SCENARIOS,
  SmartDampCpu,
  TILES,
  approach,
  generateSyntheticFrames,
  maxLumaSlew,
  type ReadyFrame,
  type SyntheticScenarioId,
} from '../src/index.js';
import { loadCore, mockFrame, type MockFrame } from './helpers.js';

interface Emitted {
  ts: number;
  damping: number;
  desat: number;
  futureKind: number;
}

/** Feeds a synthetic scenario through core → queue, mirroring `LookaheadPipeline::push_frame`. */
async function runScenario(id: SyntheticScenarioId, options: { playbackRate?: number; lookaheadMs?: number } = {}) {
  const core = await loadCore();
  const queue = new LookaheadQueue<MockFrame>({ lookaheadMs: options.lookaheadMs ?? 400 });
  const frames: MockFrame[] = [];
  const emitted: Emitted[] = [];
  let firstHazardMs: number | null = null;
  const record = (ready: ReadyFrame<MockFrame>) => {
    emitted.push({
      ts: ready.timestampMs,
      damping: ready.dampingStrength,
      desat: ready.redDesatStrength,
      futureKind: ready.futureKind,
    });
  };
  for (const f of generateSyntheticFrames(id, { fps: 60, playbackRate: options.playbackRate ?? 1 })) {
    const { metrics } = core.analyzeFrame(f.rgba, f.timestampMs);
    if (metrics.hazardLevel === 2 && firstHazardMs === null) firstHazardMs = f.timestampMs;
    const frame = mockFrame(f.index);
    frames.push(frame);
    queue.push(frame, f.timestampMs, metrics);
    queue.consumeReady(record);
  }
  for (let ready = queue.drain(); ready; ready = queue.drain()) {
    record(ready);
    ready.frame.close();
  }
  return { emitted, frames, queue, firstHazardMs };
}

describe('LookaheadQueue', () => {
  it('clamps lookahead to 200..650 ms (default 400) and caps capacity at 64', () => {
    expect(new LookaheadQueue().lookaheadMs).toBe(400);
    expect(new LookaheadQueue({ lookaheadMs: 50 }).lookaheadMs).toBe(200);
    expect(new LookaheadQueue({ lookaheadMs: 5000 }).lookaheadMs).toBe(650);
    expect(new LookaheadQueue({ lookaheadMs: Number.NaN }).lookaheadMs).toBe(400);
    expect(new LookaheadQueue({ maxFrames: 1000 }).capacity).toBe(64);
    const q = new LookaheadQueue();
    q.setLookaheadMs(10);
    expect(q.lookaheadMs).toBe(200);
  });

  it('mirrors the Rust approach() envelope with the exact ATTACK_MS/RELEASE_MS constants', () => {
    expect(ATTACK_MS).toBe(65);
    expect(RELEASE_MS).toBe(450);
    expect(approach(0, 1, 32.5)).toBeCloseTo(0.5, 12);
    expect(approach(1, 0, 225)).toBeCloseTo(0.5, 12);
    expect(approach(0.9, 1, 1000)).toBe(1);
    expect(maxLumaSlew(1)).toBeCloseTo(0.03, 12);
    expect(maxLumaSlew(0)).toBe(1);
  });

  it('damps proactively: full strength is reached before the first confirmed hazard frame is shown', async () => {
    const { emitted, firstHazardMs } = await runScenario('strobe-8hz');
    expect(firstHazardMs).not.toBeNull();
    const firstDamped = emitted.find((e) => e.damping > 0)!;
    // Damping starts one lookahead window before the first violation frame.
    expect(firstDamped.ts).toBeGreaterThanOrEqual(firstHazardMs! - 400 - 1e-6);
    expect(firstDamped.ts).toBeLessThanOrEqual(firstHazardMs! - 400 + 1000 / 60 + 1e-6);
    const atHazard = emitted.find((e) => Math.abs(e.ts - firstHazardMs!) < 1e-6)!;
    expect(atHazard.damping).toBe(1);
    // ...and it had already ramped to 1 within ATTACK_MS of onset.
    const full = emitted.find((e) => e.damping === 1)!;
    expect(full.ts - firstDamped.ts).toBeLessThanOrEqual(ATTACK_MS + 1000 / 60);
    // The calm intro before the burst is never touched.
    const burstStartMs = SYNTHETIC_SCENARIOS['strobe-8hz'].bursts[0][0] * 1000;
    expect(emitted.filter((e) => e.ts < burstStartMs - 400).every((e) => e.damping === 0)).toBe(true);
    // Release ramps down smoothly at RELEASE_MS after the last violation leaves the window.
    const lastFull = emitted.map((e) => e.damping).lastIndexOf(1);
    const after = emitted[lastFull + 1];
    expect(after.damping).toBeCloseTo(1 - (after.ts - emitted[lastFull].ts) / RELEASE_MS, 5);
  });

  it('closes every pushed frame exactly once (0 leaks) across emission and drain', async () => {
    const { frames, emitted, queue } = await runScenario('strobe-8hz');
    expect(emitted.length).toBe(frames.length);
    expect(frames.every((f) => f.closes === 1)).toBe(true);
    expect(queue.size).toBe(0);
    expect(queue.droppedFrames).toBe(0);
  });

  it('keeps clean streams in exact passthrough (damping === 0 for every frame)', async () => {
    const { emitted } = await runScenario('pan-clean');
    expect(emitted.length).toBe(600);
    expect(emitted.every((e) => e.damping === 0 && e.desat === 0 && e.futureKind === 0)).toBe(true);
    const slow = await runScenario('slow-pulse');
    expect(slow.emitted.every((e) => e.damping === 0)).toBe(true);
  });

  it('ramps red desaturation only for saturated-red hazards', async () => {
    const red = await runScenario('red-8hz');
    expect(Math.max(...red.emitted.map((e) => e.desat))).toBe(1);
    const strobe = await runScenario('strobe-8hz');
    expect(strobe.emitted.every((e) => e.desat === 0)).toBe(true);
  });

  it('treats slow-pulse at 2× playback as a hazard (wall-clock timestamps)', async () => {
    const { emitted } = await runScenario('slow-pulse', { playbackRate: 2 });
    expect(Math.max(...emitted.map((e) => e.damping))).toBe(1);
  });

  it('evicts (and closes) the oldest frames beyond the 64-frame cap', () => {
    const queue = new LookaheadQueue<MockFrame>({ lookaheadMs: 650 });
    const frames = Array.from({ length: 100 }, (_, i) => mockFrame(i));
    frames.forEach((f, i) => expect(queue.push(f, i, null)).toBe(true));
    expect(queue.size).toBe(64);
    expect(queue.droppedFrames).toBe(36);
    expect(frames.slice(0, 36).every((f) => f.closes === 1)).toBe(true);
    expect(frames.slice(36).every((f) => f.closes === 0)).toBe(true);
    queue.dispose();
    expect(frames.every((f) => f.closes === 1)).toBe(true);
    // After dispose, pushes are rejected and the frame is still released.
    const late = mockFrame(999);
    expect(queue.push(late, 10_000, null)).toBe(false);
    expect(late.closes).toBe(1);
  });

  it('rejects non-increasing timestamps and closes the rejected frame', () => {
    const queue = new LookaheadQueue<MockFrame>();
    const a = mockFrame(1);
    const b = mockFrame(2);
    const c = mockFrame(3);
    expect(queue.push(a, 10, null)).toBe(true);
    expect(queue.push(b, 10, null)).toBe(false);
    expect(queue.push(c, Number.NaN, null)).toBe(false);
    expect([a.closes, b.closes, c.closes]).toEqual([0, 1, 1]);
  });

  it('pop() transfers ownership; consumeReady() closes even if the consumer throws', () => {
    const queue = new LookaheadQueue<MockFrame>({ lookaheadMs: 200 });
    const frames = Array.from({ length: 30 }, (_, i) => mockFrame(i));
    frames.forEach((f, i) => queue.push(f, i * 20, null));
    const popped = queue.pop()!;
    expect(popped.frame.id).toBe(0);
    expect(popped.frame.closes).toBe(0); // caller owns it
    popped.frame.close();
    expect(() =>
      queue.consumeReady(() => {
        throw new Error('consumer failure');
      }),
    ).toThrow('consumer failure');
    expect(frames[1].closes).toBe(1);
    const seen: number[] = [];
    queue.consumeReady((ready) => seen.push(ready.frame.id));
    expect(seen.length).toBeGreaterThan(0);
    for (const id of seen) expect(frames[id].closes).toBe(1);
    queue.flushCut();
    expect(frames.every((f) => f.closes === 1)).toBe(true);
    expect(queue.size).toBe(0);
    expect(queue.dampingStrength).toBe(0);
  });

  it('drains by wall clock when no new frames arrive (paused media)', () => {
    const queue = new LookaheadQueue<MockFrame>({ lookaheadMs: 400 });
    for (let i = 0; i < 10; i += 1) queue.push(mockFrame(i), 1000 + i * 16, null);
    expect(queue.pop()).toBeNull(); // newest-timestamp clock: not ready yet
    expect(queue.isReady(1000 + 399)).toBe(false);
    let count = queue.consumeReady(() => {}, 1000 + 400);
    expect(count).toBe(1);
    count = queue.consumeReady(() => {}, 5000);
    expect(count).toBe(9);
    expect(queue.size).toBe(0);
  });

  it('plans futureKind across [front, front + lookahead] like LookaheadPipeline', () => {
    const queue = new LookaheadQueue<MockFrame>({ lookaheadMs: 400 });
    const hazard = { hazardLevel: 2, hazardKind: 2 };
    const caution = { hazardLevel: 1, hazardKind: 1 };
    queue.push(mockFrame(0), 0, null);
    queue.push(mockFrame(1), 100, caution); // level 1 never counts as a violation
    queue.push(mockFrame(2), 400, hazard); // exactly at the window edge: included
    queue.push(mockFrame(3), 401, null);
    const first = queue.pop()!;
    expect(first.futureKind).toBe(2);
    expect(first.dampingStrength).toBe(1); // first frame uses delta = ATTACK_MS
    expect(first.redDesatStrength).toBe(1);
    expect(first.maxLumaSlew).toBeCloseTo(0.03, 12);
    expect(first.dimFactor).toBe(0);
  });
});

describe('Lookahead + Smart Damp end to end (Rust benchmark CaseResult::passed parity)', () => {
  const cases: Array<[SyntheticScenarioId, number]> = [
    ['strobe-8hz', 1],
    ['red-8hz', 1],
    ['sine-10hz', 1],
    ['localized-30', 1],
    ['slow-pulse', 2],
    ['pan-clean', 1],
    ['slow-pulse', 1],
  ];

  it.each(cases)('%s at %d× leaves zero hazard frames in the mitigated output', async (id, rate) => {
    const source = await loadCore();
    const filteredCore = await loadCore();
    const queue = new LookaheadQueue<{ rgba: Uint8ClampedArray; close?: () => void }>({ lookaheadMs: 400 });
    const filter = new SmartDampCpu(TILES);
    const out = new Uint8Array(INPUT_LEN);
    let sourceHazard = 0;
    let filteredHazard = 0;
    let modified = 0;
    let emitted = 0;
    let maxDamping = 0;
    const inspect = (ready: ReadyFrame<{ rgba: Uint8ClampedArray }>) => {
      filter.filterFrame(ready.frame.rgba, out, ready.dampingStrength, ready.redDesatStrength);
      emitted += 1;
      maxDamping = Math.max(maxDamping, ready.dampingStrength);
      if (out.some((v, i) => v !== ready.frame.rgba[i])) modified += 1;
      if (filteredCore.analyzeFrame(out, ready.timestampMs).metrics.hazardLevel === 2) filteredHazard += 1;
    };
    let total = 0;
    for (const f of generateSyntheticFrames(id, { fps: 60, playbackRate: rate })) {
      const { metrics } = source.analyzeFrame(f.rgba, f.timestampMs);
      if (metrics.hazardLevel === 2) sourceHazard += 1;
      queue.push({ rgba: f.rgba }, f.timestampMs, metrics);
      queue.consumeReady(inspect);
      total += 1;
    }
    for (let ready = queue.drain(); ready; ready = queue.drain()) inspect(ready);

    expect(emitted).toBe(total);
    expect(filteredHazard).toBe(0);
    const hazardous = SYNTHETIC_SCENARIOS[id].hazardous || rate >= (SYNTHETIC_SCENARIOS[id].hazardousAtRate ?? Infinity);
    if (hazardous) {
      expect(sourceHazard).toBeGreaterThan(0);
      expect(modified).toBeGreaterThan(0);
      expect(maxDamping).toBeGreaterThan(0.9);
    } else {
      expect(sourceHazard).toBe(0);
      expect(modified).toBe(0);
      expect(maxDamping).toBe(0);
    }
  });
});
