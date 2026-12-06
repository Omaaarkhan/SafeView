import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GRID_W, INPUT_LEN, loadSafeViewCore, type SafeViewCore } from '../src/index.js';

export const WASM_PATH = fileURLToPath(new URL('../assets/safeview-core.wasm', import.meta.url));
export const WASM_BYTES = readFileSync(WASM_PATH);

export function loadCore(): Promise<SafeViewCore> {
  return loadSafeViewCore({ bytes: WASM_BYTES });
}

/** Port of the Rust benchmark's `high()` square-wave helper. */
export function high(hz: number, timeMs: number): boolean {
  return Math.floor((2 * hz * timeMs) / 1000 + 1e-9) % 2 === 0;
}

/** Full-frame solid RGB grid frame. */
export function solidFrame(rgb: readonly [number, number, number]): Uint8Array {
  const frame = new Uint8Array(INPUT_LEN).fill(255);
  for (let i = 0; i < INPUT_LEN; i += 4) {
    frame[i] = rgb[0];
    frame[i + 1] = rgb[1];
    frame[i + 2] = rgb[2];
  }
  return frame;
}

/** Benchmark `Signal::Quadrant`: 26×15 tiles (30.1%) strobing on black. */
export function quadrantFrame(on: boolean): Uint8Array {
  const frame = solidFrame([0, 0, 0]);
  for (let i = 0; i < INPUT_LEN / 4; i += 1) {
    const x = i % GRID_W;
    const y = Math.floor(i / GRID_W);
    if (on && x < 26 && y < 15) frame.fill(255, i * 4, i * 4 + 3);
  }
  return frame;
}

export interface MockFrame {
  id: number;
  closes: number;
  close: () => void;
}

export function mockFrame(id: number): MockFrame {
  const frame: MockFrame = {
    id,
    closes: 0,
    close: () => {
      frame.closes += 1;
    },
  };
  return frame;
}
