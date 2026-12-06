/**
 * Minimal Canvas / VideoFrame doubles for Node. Pixel content is tracked symbolically:
 * every source carries `__rgba` (48×27 bytes) and drawing propagates it, so the guard's
 * analysis, capture, delay and rendering paths can be exercised end to end.
 */
export interface PixelSource {
  width?: number;
  height?: number;
  __rgba?: Uint8ClampedArray;
  __tainted?: boolean;
}

export interface DrawRecord {
  pixels: Uint8ClampedArray | null;
  alpha: number;
  filter: string;
}

function pixelsOf(src: unknown): { pixels: Uint8ClampedArray | null; tainted: boolean } {
  const s = src as PixelSource & { ctx?: MockContext2D; tainted?: boolean };
  if (s.__rgba) return { pixels: s.__rgba, tainted: !!s.__tainted };
  if (s.ctx) return { pixels: s.ctx.current, tainted: !!s.tainted };
  return { pixels: null, tainted: !!s.__tainted };
}

export class MockContext2D {
  current: Uint8ClampedArray | null = null;
  draws: DrawRecord[] = [];
  fills = 0;
  globalAlpha = 1;
  filter = 'none';
  fillStyle = '#000';
  strokeStyle = '#000';
  lineWidth = 1;
  imageSmoothingEnabled = true;
  imageSmoothingQuality = 'low';
  globalCompositeOperation = 'source-over';
  private stack: Array<[number, string]> = [];

  constructor(readonly canvas: MockCanvas) {}

  drawImage(src: unknown): void {
    const { pixels, tainted } = pixelsOf(src);
    if (tainted) this.canvas.tainted = true;
    this.current = pixels;
    this.draws.push({ pixels, alpha: this.globalAlpha, filter: this.filter });
  }
  putImageData(image: { data: Uint8ClampedArray }): void {
    this.current = image.data;
  }
  getImageData(_x: number, _y: number, w: number, h: number) {
    if (this.canvas.tainted) throw new DOMException('The canvas has been tainted', 'SecurityError');
    const data = new Uint8ClampedArray(w * h * 4);
    if (this.current && this.current.length === data.length) data.set(this.current);
    return { data, width: w, height: h };
  }
  fillRect(): void {
    this.fills += 1;
  }
  save(): void {
    this.stack.push([this.globalAlpha, this.filter]);
  }
  restore(): void {
    const top = this.stack.pop();
    if (top) [this.globalAlpha, this.filter] = top;
  }
  beginPath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  stroke(): void {}
}

export class MockCanvas {
  static created = 0;
  ctx: MockContext2D | null = null;
  tainted = false;
  dataset: Record<string, string> = {};
  constructor(
    public width = 300,
    public height = 150,
  ) {
    MockCanvas.created += 1;
  }
  getContext(type: string): MockContext2D | null {
    if (type !== '2d') return null; // no WebGL2 in Node → exercises the 2D fallback
    this.ctx ??= new MockContext2D(this);
    return this.ctx;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

export class MockVideoFrame {
  static live = 0;
  static created = 0;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly __rgba: Uint8ClampedArray | undefined;
  private closed = false;
  constructor(src: PixelSource & { videoWidth?: number; videoHeight?: number }, _init?: unknown) {
    if (src.__tainted) throw new DOMException('Tainted source', 'SecurityError');
    this.displayWidth = src.videoWidth ?? src.width ?? 0;
    this.displayHeight = src.videoHeight ?? src.height ?? 0;
    this.__rgba = src.__rgba;
    MockVideoFrame.live += 1;
    MockVideoFrame.created += 1;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    MockVideoFrame.live -= 1;
  }
  static reset(): void {
    MockVideoFrame.live = 0;
    MockVideoFrame.created = 0;
  }
}

/** A fake `<video>`: EventTarget + the fields VideoGuard touches + manual rVFC driving. */
export class MockVideo extends EventTarget {
  videoWidth = 48;
  videoHeight = 27;
  readyState = 4;
  paused = false;
  currentTime = 0;
  currentSrc = '';
  src = '';
  crossOrigin: string | null = null;
  mediaKeys: object | null = null;
  __rgba: Uint8ClampedArray | undefined;
  __tainted = false;
  private callbacks = new Map<number, (now: number, meta: { mediaTime: number; presentedFrames: number; expectedDisplayTime: number }) => void>();
  private nextHandle = 1;
  private presented = 0;

  requestVideoFrameCallback(cb: (now: number, meta: { mediaTime: number; presentedFrames: number; expectedDisplayTime: number }) => void): number {
    const handle = this.nextHandle++;
    this.callbacks.set(handle, cb);
    return handle;
  }
  cancelVideoFrameCallback(handle: number): void {
    this.callbacks.delete(handle);
  }
  get pendingCallbacks(): number {
    return this.callbacks.size;
  }
  /** Presents a frame: sets pixels and fires pending rVFC callbacks. */
  present(rgba: Uint8ClampedArray, nowMs: number, mediaTime: number): void {
    this.__rgba = rgba;
    this.currentTime = mediaTime;
    this.presented += 1;
    const pending = [...this.callbacks.values()];
    this.callbacks.clear();
    for (const cb of pending) cb(nowMs, { mediaTime, presentedFrames: this.presented, expectedDisplayTime: nowMs + 16 });
  }
}
