import { SYNTHETIC_SCENARIOS, createSyntheticMarkerBuffer, type SyntheticScenarioId } from '@safeview/web-engine';

export interface MarkerSyncState {
  scenario: SyntheticScenarioId;
  /** Live-edge media time (s); the click track starts here and is delayed by `delayMs`. */
  mediaSec: number;
  speed: number;
  playing: boolean;
  /** Same lookahead as the video, so clicks land on the guarded (delayed) frames. */
  delayMs: number;
}

/**
 * Audible A/V sync check: a looped click per flash onset (from `createSyntheticMarkerBuffer`)
 * routed through a `DelayNode` set to the guard's lookahead, exactly like `AudioDelaySync`
 * delays a real `<video>`'s audio.
 */
export class MarkerAudio {
  private readonly ctx: AudioContext;
  private readonly delay: DelayNode;
  private readonly gain: GainNode;
  private readonly buffers = new Map<SyntheticScenarioId, AudioBuffer>();
  private source: AudioBufferSourceNode | null = null;
  private disposed = false;

  constructor(createContext: () => AudioContext = () => new AudioContext({ latencyHint: 'interactive' })) {
    this.ctx = createContext();
    this.delay = this.ctx.createDelay(1.0);
    this.gain = this.ctx.createGain();
    this.gain.gain.value = 0.8;
    this.delay.connect(this.gain).connect(this.ctx.destination);
  }

  /** Must be called from a user gesture at least once (autoplay policy). */
  async resume(): Promise<void> {
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  setDelayMs(ms: number): void {
    if (this.disposed) return;
    this.delay.delayTime.setTargetAtTime(Math.min(Math.max(ms, 0), 1000) / 1000, this.ctx.currentTime, 0.02);
  }

  /** Restarts the click loop aligned to the given live-edge media time. */
  sync(state: MarkerSyncState): void {
    if (this.disposed) return;
    this.stopSource();
    this.setDelayMs(state.delayMs);
    const scenario = SYNTHETIC_SCENARIOS[state.scenario];
    if (!state.playing || scenario.flashHz <= 0) return;
    let buffer = this.buffers.get(state.scenario);
    if (!buffer) {
      buffer = createSyntheticMarkerBuffer(this.ctx, state.scenario, { toneHz: 1400, clickMs: 14, gain: 0.3 });
      this.buffers.set(state.scenario, buffer);
    }
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.playbackRate.value = state.speed;
    source.connect(this.delay);
    const d = scenario.durationSec;
    const offset = ((state.mediaSec % d) + d) % d;
    source.start(0, offset);
    this.source = source;
  }

  /** Pauses active marker playback without closing the AudioContext. */
  pause(): void {
    this.stopSource();
  }

  private stopSource(): void {
    if (!this.source) return;
    try {
      this.source.stop();
    } catch {
      /* never started */
    }
    this.source.disconnect();
    this.source = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.stopSource();
    this.disposed = true;
    void this.ctx.close().catch(() => undefined);
  }
}
