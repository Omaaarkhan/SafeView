import {
  ATTACK_MS,
  DEFAULT_LOOKAHEAD_MS,
  HAZARD_SATURATED_RED,
  MAX_QUEUED_FRAMES,
  TIME_EPSILON_MS,
  approach,
  clampLookaheadMs,
  maxLumaSlew,
} from './constants.js';
import type { FrameMetrics, HazardKind, HazardSignal } from './types.js';

/** Anything holding a releasable resource (`VideoFrame`, `ImageBitmap`, pooled snapshot …). */
export interface Closable {
  close?: () => void;
}

export interface LookaheadQueueOptions {
  /** Delay in ms, clamped to 200..650 (default 400). */
  lookaheadMs?: number;
  /** Hard cap on buffered frames (default and maximum 64). */
  maxFrames?: number;
}

/**
 * A frame leaving the queue together with the proactive mitigation envelope planned
 * for it. When returned by `pop()`/`drain()`, **the caller owns `frame` and must call
 * `frame.close()`** (or use `consumeReady()`, which closes it for you).
 */
export interface ReadyFrame<TFrame> {
  frame: TFrame;
  timestampMs: number;
  /** This frame's own confirmed hazard kind (0 unless hazard level 2). */
  hazardKind: HazardKind;
  /** OR of confirmed hazard kinds in `[timestampMs, timestampMs + lookaheadMs]`. */
  futureKind: HazardKind;
  dampingStrength: number;
  redDesatStrength: number;
  maxLumaSlew: number;
  dimFactor: number;
  metrics: FrameMetrics | null;
}

interface Entry<TFrame> {
  frame: TFrame;
  timestampMs: number;
  hazardKind: HazardKind;
  metrics: FrameMetrics | null;
}

function closeFrame(frame: Closable): void {
  try {
    frame.close?.();
  } catch {
    /* an already-closed frame must not break eviction */
  }
}

/**
 * Wall-clock delay queue mirroring `LookaheadPipeline` in `crates/safeview-core/src/mitigation.rs`.
 *
 * Ownership: `push()` always takes ownership of the frame. The queue closes it on
 * rejection, cap eviction, `flushCut()` and `dispose()`. Frames handed out by `pop()` /
 * `drain()` belong to the caller; frames handed to a `consumeReady()` callback are closed
 * by the queue as soon as the callback returns (or throws).
 */
export class LookaheadQueue<TFrame extends Closable = Closable> {
  private readonly frames: Entry<TFrame>[] = [];
  private head = 0;
  private lookahead: number;
  private readonly maxFrames: number;
  private newestMs: number | null = null;
  private displayedMs: number | null = null;
  private damping = 0;
  private redDesat = 0;
  private disposed = false;
  /** Frames closed without being emitted (cap overflow). */
  droppedFrames = 0;

  constructor(options: LookaheadQueueOptions = {}) {
    this.lookahead = clampLookaheadMs(options.lookaheadMs ?? DEFAULT_LOOKAHEAD_MS);
    const cap = options.maxFrames ?? MAX_QUEUED_FRAMES;
    this.maxFrames = Math.max(1, Math.min(MAX_QUEUED_FRAMES, Math.floor(cap)));
  }

  get lookaheadMs(): number {
    return this.lookahead;
  }

  get capacity(): number {
    return this.maxFrames;
  }

  get size(): number {
    return this.frames.length - this.head;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Current proactive envelope (of the most recently emitted frame). */
  get dampingStrength(): number {
    return this.damping;
  }

  get redDesatStrength(): number {
    return this.redDesat;
  }

  /** Timestamp of the oldest buffered frame, or null. */
  get frontTimestampMs(): number | null {
    return this.size > 0 ? this.frames[this.head].timestampMs : null;
  }

  get newestTimestampMs(): number | null {
    return this.newestMs;
  }

  setLookaheadMs(ms: number): void {
    this.lookahead = clampLookaheadMs(ms);
  }

  /**
   * Buffers a frame. Ownership transfers to the queue in all cases. Returns `false`
   * (and closes the frame) for non-finite or non-increasing timestamps, or after dispose.
   * Only hazard level 2 marks the frame as a confirmed violation, as in Rust.
   */
  push(frame: TFrame, timestampMs: number, signal?: HazardSignal | FrameMetrics | null): boolean {
    if (
      this.disposed ||
      !Number.isFinite(timestampMs) ||
      (this.newestMs !== null && !(timestampMs > this.newestMs))
    ) {
      closeFrame(frame);
      return false;
    }
    const hazardKind = signal && signal.hazardLevel === 2 ? signal.hazardKind | 0 : 0;
    const metrics = signal && 'meanLuma' in signal ? (signal as FrameMetrics) : null;
    this.newestMs = timestampMs;
    this.frames.push({ frame, timestampMs, hazardKind, metrics });
    while (this.size > this.maxFrames) {
      const evicted = this.shift();
      closeFrame(evicted.frame);
      this.droppedFrames += 1;
    }
    return true;
  }

  /**
   * True when the front frame has waited `lookaheadMs`. Without `nowMs` the newest input
   * timestamp is the clock (exact Rust semantics); with `nowMs` the wall clock is used, so
   * the tail drains while media is paused.
   */
  isReady(nowMs?: number): boolean {
    if (this.size === 0) return false;
    const clock = nowMs ?? this.newestMs;
    if (clock === null || clock === undefined) return false;
    return clock - this.frames[this.head].timestampMs + TIME_EPSILON_MS >= this.lookahead;
  }

  /** Pops the oldest frame if ready. The caller owns (and must close) the returned frame. */
  pop(nowMs?: number): ReadyFrame<TFrame> | null {
    if (!this.isReady(nowMs)) return null;
    return this.drain();
  }

  /** Pops the oldest frame regardless of readiness (emit the tail after the last input). */
  drain(): ReadyFrame<TFrame> | null {
    if (this.size === 0) return null;
    const entry = this.shift();
    let futureKind = entry.hazardKind;
    for (let i = this.head; i < this.frames.length; i += 1) {
      const other = this.frames[i];
      if (other.timestampMs - entry.timestampMs > this.lookahead + TIME_EPSILON_MS) break;
      futureKind |= other.hazardKind;
    }
    const previous = this.displayedMs;
    this.displayedMs = entry.timestampMs;
    const deltaMs = previous === null ? ATTACK_MS : entry.timestampMs - previous;
    this.damping = approach(this.damping, futureKind !== 0 ? 1 : 0, deltaMs);
    this.redDesat = approach(
      this.redDesat,
      (futureKind & HAZARD_SATURATED_RED) !== 0 ? 1 : 0,
      deltaMs,
    );
    return {
      frame: entry.frame,
      timestampMs: entry.timestampMs,
      hazardKind: entry.hazardKind,
      futureKind,
      dampingStrength: this.damping,
      redDesatStrength: this.redDesat,
      maxLumaSlew: maxLumaSlew(this.damping),
      dimFactor: 1 - this.damping,
      metrics: entry.metrics,
    };
  }

  /**
   * Pops every ready frame, invoking `consumer` for each, and closes each frame right
   * after its callback returns. The callback must not keep the frame. Returns the count.
   */
  consumeReady(consumer: (ready: ReadyFrame<TFrame>, isLast: boolean) => void, nowMs?: number): number {
    let count = 0;
    for (let ready = this.pop(nowMs); ready; ready = this.pop(nowMs)) {
      count += 1;
      try {
        consumer(ready, !this.isReady(nowMs));
      } finally {
        closeFrame(ready.frame);
      }
    }
    return count;
  }

  /** Discards (and closes) all buffered frames and resets temporal state, as `flush_cut`. */
  flushCut(): void {
    while (this.size > 0) closeFrame(this.shift().frame);
    this.frames.length = 0;
    this.head = 0;
    this.newestMs = null;
    this.displayedMs = null;
    this.damping = 0;
    this.redDesat = 0;
  }

  /** Closes everything; later pushes are rejected (and their frames closed). */
  dispose(): void {
    this.flushCut();
    this.disposed = true;
  }

  private shift(): Entry<TFrame> {
    const entry = this.frames[this.head];
    this.frames[this.head] = undefined as unknown as Entry<TFrame>;
    this.head += 1;
    if (this.head > 32 && this.head * 2 >= this.frames.length) {
      this.frames.splice(0, this.head);
      this.head = 0;
    }
    return entry;
  }
}
