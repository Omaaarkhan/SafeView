import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioDelaySync, hasAudioGraph } from '../src/index.js';

class MockParam {
  value = 0;
  setTargetAtTime = vi.fn((value: number) => {
    this.value = value;
  });
}

class MockAudioContext {
  static instances: MockAudioContext[] = [];
  static bound = new WeakSet<object>();
  state: AudioContextState = 'running';
  currentTime = 1.5;
  destination = { kind: 'destination' };
  delays: Array<{ delayTime: MockParam; connect: ReturnType<typeof vi.fn> }> = [];
  listeners = new Set<() => void>();
  createMediaElementSource = vi.fn((media: object) => {
    // Real browsers throw InvalidStateError on a second binding.
    if (MockAudioContext.bound.has(media)) throw new DOMException('already connected', 'InvalidStateError');
    MockAudioContext.bound.add(media);
    return { connect: vi.fn() };
  });
  createDelay = vi.fn(() => {
    const node = { delayTime: new MockParam(), connect: vi.fn() };
    this.delays.push(node);
    return node;
  });
  resume = vi.fn(async () => {
    this.state = 'running';
    this.listeners.forEach((l) => l());
  });
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  addEventListener(_type: string, listener: () => void) {
    this.listeners.add(listener);
  }
  removeEventListener(_type: string, listener: () => void) {
    this.listeners.delete(listener);
  }
  constructor() {
    MockAudioContext.instances.push(this);
  }
}

function mockMedia(src = ''): HTMLMediaElement {
  return { currentSrc: src, src, crossOrigin: null } as unknown as HTMLMediaElement;
}

describe('AudioDelaySync', () => {
  beforeEach(() => {
    MockAudioContext.instances = [];
    vi.stubGlobal('AudioContext', MockAudioContext);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('binds createMediaElementSource only once per element across instances (WeakMap reuse)', () => {
    const media = mockMedia();
    const first = new AudioDelaySync(media, { delayMs: 400 });
    const second = new AudioDelaySync(media, { delayMs: 300 });
    expect(MockAudioContext.instances).toHaveLength(1);
    const ctx = MockAudioContext.instances[0];
    expect(ctx.createMediaElementSource).toHaveBeenCalledTimes(1);
    expect(ctx.createDelay).toHaveBeenCalledTimes(1);
    expect(first.context).toBe(second.context);
    expect(hasAudioGraph(media)).toBe(true);
    expect(first.status).toBe('synced');
    first.dispose();
    second.dispose();
    const third = new AudioDelaySync(media, { delayMs: 200 });
    expect(MockAudioContext.instances).toHaveLength(1);
    expect(ctx.createMediaElementSource).toHaveBeenCalledTimes(1);
    expect(third.status).toBe('synced');
    // A different element gets its own graph.
    new AudioDelaySync(mockMedia());
    expect(MockAudioContext.instances).toHaveLength(2);
  });

  it('smoothly sets the delay with setTargetAtTime (τ = 0.02 s), clamped to 0..0.95 s', () => {
    const sync = new AudioDelaySync(mockMedia());
    const param = MockAudioContext.instances[0].delays[0].delayTime;
    sync.setDelayMs(400);
    expect(param.setTargetAtTime).toHaveBeenLastCalledWith(0.4, 1.5, 0.02);
    sync.setDelayMs(5000);
    expect(param.setTargetAtTime).toHaveBeenLastCalledWith(0.95, 1.5, 0.02);
    expect(sync.delayMs).toBe(950);
    sync.setDelayMs(-20);
    expect(param.setTargetAtTime).toHaveBeenLastCalledWith(0, 1.5, 0.02);
  });

  it('bypass() ramps the delay to 0 smoothly and setDelayMs() re-engages', () => {
    const sync = new AudioDelaySync(mockMedia(), { delayMs: 400 });
    const param = MockAudioContext.instances[0].delays[0].delayTime;
    sync.bypass();
    expect(param.setTargetAtTime).toHaveBeenLastCalledWith(0, 1.5, 0.02);
    expect(sync.status).toBe('bypassed');
    sync.setDelayMs(400);
    expect(sync.status).toBe('synced');
    expect(param.value).toBe(0.4);
    sync.dispose();
    expect(param.setTargetAtTime).toHaveBeenLastCalledWith(0, 1.5, 0.02);
  });

  it('reports suspended contexts (autoplay policy) and resumes them', async () => {
    vi.stubGlobal(
      'AudioContext',
      class extends MockAudioContext {
        constructor() {
          super();
          this.state = 'suspended';
        }
      },
    );
    const statuses: string[] = [];
    const media = mockMedia();
    const sync = new AudioDelaySync(media, { delayMs: 400, onStatusChange: (s) => statuses.push(s) });
    expect(sync.status).toBe('suspended');
    // Must not call createMediaElementSource while AudioContext is suspended.
    expect(MockAudioContext.instances[0].createMediaElementSource).not.toHaveBeenCalled();
    expect(hasAudioGraph(media)).toBe(false);
    await expect(sync.resume()).resolves.toBe('synced');
    expect(MockAudioContext.instances[0].createMediaElementSource).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(['suspended', 'synced']);
  });

  it('closes a suspended context on dispose without permanently binding the media element', () => {
    vi.stubGlobal(
      'AudioContext',
      class extends MockAudioContext {
        constructor() {
          super();
          this.state = 'suspended';
        }
      },
    );
    const media = mockMedia();
    const sync = new AudioDelaySync(media, { delayMs: 400 });
    expect(sync.status).toBe('suspended');
    sync.dispose();
    expect(hasAudioGraph(media)).toBe(false);
    expect(MockAudioContext.instances[0].createMediaElementSource).not.toHaveBeenCalled();
    expect(MockAudioContext.instances[0].close).toHaveBeenCalledTimes(1);
  });

  it('bypass() followed by resume() on a suspended context never binds createMediaElementSource', async () => {
    vi.stubGlobal(
      'AudioContext',
      class extends MockAudioContext {
        constructor() {
          super();
          this.state = 'suspended';
        }
      },
    );
    const media = mockMedia();
    const sync = new AudioDelaySync(media, { delayMs: 400 });
    expect(sync.status).toBe('suspended');
    sync.bypass();
    expect(sync.status).toBe('bypassed');
    expect(MockAudioContext.instances[0].close).toHaveBeenCalledTimes(1);
    await sync.resume();
    expect(hasAudioGraph(media)).toBe(false);
    expect(MockAudioContext.instances[0].createMediaElementSource).not.toHaveBeenCalled();
    // Re-engaging with setDelayMs() attaches a fresh context.
    sync.setDelayMs(400);
    expect(sync.status).toBe('suspended');
    await expect(sync.resume()).resolves.toBe('synced');
    expect(hasAudioGraph(media)).toBe(true);
    sync.dispose();
  });

  it('reports unavailable when a bound reused element switches to cross-origin without CORS', () => {
    vi.stubGlobal('location', { href: 'https://site.test/watch', origin: 'https://site.test' });
    const listeners = new Map<string, Set<() => void>>();
    const media = {
      currentSrc: 'https://site.test/clip.mp4',
      src: 'https://site.test/clip.mp4',
      crossOrigin: null as string | null,
      addEventListener(type: string, cb: () => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      },
      removeEventListener(type: string, cb: () => void) {
        listeners.get(type)?.delete(cb);
      },
    };
    const sync = new AudioDelaySync(media as unknown as HTMLMediaElement, { delayMs: 400 });
    expect(sync.status).toBe('synced');
    // Source swaps to cross-origin without CORS on the same element.
    media.currentSrc = 'https://cdn.other.test/no-cors.mp4';
    media.src = 'https://cdn.other.test/no-cors.mp4';
    listeners.get('loadstart')?.forEach((cb) => cb());
    expect(sync.status).toBe('unavailable');
    sync.markCorsBlocked();
    expect(sync.status).toBe('unavailable');
    // Switching back to a same-origin source recovers.
    media.currentSrc = 'https://site.test/clip2.mp4';
    media.src = 'https://site.test/clip2.mp4';
    listeners.get('loadstart')?.forEach((cb) => cb());
    sync.setDelayMs(400);
    expect(sync.status).toBe('synced');
    sync.dispose();
  });

  it('reports unavailable instead of throwing when the element is already owned', () => {
    const media = mockMedia();
    MockAudioContext.bound.add(media as unknown as object);
    const sync = new AudioDelaySync(media);
    expect(sync.status).toBe('unavailable');
    expect(sync.detail).toMatch(/already connected/);
    expect(MockAudioContext.instances[0].close).toHaveBeenCalled();
    expect(() => sync.setDelayMs(400)).not.toThrow();
    expect(sync.status).toBe('unavailable');
  });

  it('reports unavailable when Web Audio is missing', () => {
    vi.stubGlobal('AudioContext', undefined);
    const sync = new AudioDelaySync(mockMedia());
    expect(sync.status).toBe('unavailable');
  });

  it('refuses cross-origin media without CORS so the page is never muted', () => {
    vi.stubGlobal('location', { href: 'https://site.test/watch', origin: 'https://site.test' });
    const foreign = mockMedia('https://cdn.other.test/video.mp4');
    const sync = new AudioDelaySync(foreign);
    expect(sync.status).toBe('unavailable');
    expect(MockAudioContext.instances).toHaveLength(0);
    const cors = mockMedia('https://cdn.other.test/video.mp4');
    (cors as { crossOrigin: string | null }).crossOrigin = 'anonymous';
    expect(new AudioDelaySync(cors).status).toBe('synced');
    expect(new AudioDelaySync(mockMedia('blob:https://site.test/abc')).status).toBe('synced');
  });
});
