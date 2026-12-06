import { GRID_H, GRID_W, HAZARD_LUMINANCE, HAZARD_SATURATED_RED } from './constants.js';
import { encodeSrgb } from './smartDamp.js';
import type { HazardKind, SyntheticScenarioId } from './types.js';

type Rgb = readonly [number, number, number];

export interface SyntheticScenario {
  id: SyntheticScenarioId;
  label: string;
  description: string;
  /** Loop length in seconds of media time. */
  durationSec: number;
  /** `[start, end)` media-time intervals (s) with active flashing content. */
  bursts: ReadonlyArray<readonly [number, number]>;
  /** Flash (full on/off cycle) frequency during bursts, Hz. 0 for none. */
  flashHz: number;
  /** Whether the scenario violates the standard preset at 1× playback. */
  hazardous: boolean;
  /** Expected confirmed hazard kind at 1× (0 for safe scenarios). */
  expectedKind: HazardKind;
  /** Playback rate at which a safe scenario becomes hazardous (slow-pulse: 2). */
  hazardousAtRate?: number;
}

const BURSTS: ReadonlyArray<readonly [number, number]> = [
  [2.5, 5.0],
  [7.0, 8.5],
];

export const SYNTHETIC_SCENARIOS: Readonly<Record<SyntheticScenarioId, SyntheticScenario>> = {
  'strobe-8hz': {
    id: 'strobe-8hz',
    label: '8 Hz full-frame strobe',
    description: 'White/black flash bursts at 8 Hz between calm intro, interlude and outro scenes.',
    durationSec: 10,
    bursts: BURSTS,
    flashHz: 8,
    hazardous: true,
    expectedKind: HAZARD_LUMINANCE,
  },
  'red-8hz': {
    id: 'red-8hz',
    label: '8 Hz saturated red',
    description: 'Near-isoluminant saturated red / cyan alternation at 8 Hz (red-flash rule).',
    durationSec: 10,
    bursts: BURSTS,
    flashHz: 8,
    hazardous: true,
    expectedKind: HAZARD_SATURATED_RED,
  },
  'sine-10hz': {
    id: 'sine-10hz',
    label: '10 Hz sinusoidal ramp',
    description: 'Smooth 10 Hz sinusoidal luminance modulation; no hard edges, still hazardous.',
    durationSec: 10,
    bursts: BURSTS,
    flashHz: 10,
    hazardous: true,
    expectedKind: HAZARD_LUMINANCE,
  },
  'localized-30': {
    id: 'localized-30',
    label: '30% localized strobe',
    description: '8 Hz strobe confined to the top-left quadrant (30.1% of the frame) over a calm scene.',
    durationSec: 10,
    bursts: BURSTS,
    flashHz: 8,
    hazardous: true,
    expectedKind: HAZARD_LUMINANCE,
  },
  'pan-clean': {
    id: 'pan-clean',
    label: 'Fast checkerboard pan',
    description: 'High-contrast checkerboard camera pan. Motion, not flashing: must never trigger.',
    durationSec: 10,
    bursts: [[0, 10]],
    flashHz: 0,
    hazardous: false,
    expectedKind: 0,
  },
  'slow-pulse': {
    id: 'slow-pulse',
    label: '2.2 Hz slow pulse',
    description: 'Full-frame 2.2 Hz pulse: safe at 1×, hazardous at 2× playback speed (4.4 flashes/s).',
    durationSec: 10,
    bursts: [[2.5, 8.5]],
    flashHz: 2.2,
    hazardous: false,
    expectedKind: 0,
    hazardousAtRate: 2,
  },
};

export const SYNTHETIC_SCENARIO_IDS = Object.keys(SYNTHETIC_SCENARIOS) as SyntheticScenarioId[];

// Localized quadrant: 26 × 15 tiles of the 48 × 27 grid = 390 tiles = 30.1 %.
const QUADRANT_W = 26 / GRID_W;
const QUADRANT_H = 15 / GRID_H;
// Pan: 4-tile cells moving 120 tiles/s (as the Rust benchmark's checkerboard pans).
const PAN_CELLS_X = GRID_W / 4;
const PAN_CELLS_Y = GRID_H / 4;
const PAN_SPEED = 120 / GRID_W; // frame widths per second

const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [255, 255, 255];
const RED: Rgb = [255, 0, 0];
const CYAN: Rgb = [0, 142, 142];
const CALM_TOP: Rgb = [24, 32, 56];
const CALM_BOTTOM: Rgb = [46, 58, 88];
const CALM_ORB: Rgb = [92, 116, 164];

function linearGray(value: number): Rgb {
  const v = encodeSrgb(Math.min(Math.max(value, 0), 1));
  return [v, v, v];
}

/** Square-wave phase helper mirroring the Rust benchmark's `high()`. */
function high(hz: number, t: number): boolean {
  return Math.floor(2 * hz * t + 1e-9) % 2 === 0;
}

/** Wraps media time into the scenario loop. */
export function scenarioTime(id: SyntheticScenarioId, timeSec: number): number {
  const d = SYNTHETIC_SCENARIOS[id].durationSec;
  return ((timeSec % d) + d) % d;
}

/** Active burst `[start, end)` containing `t`, if any. */
export function activeBurst(id: SyntheticScenarioId, timeSec: number): readonly [number, number] | null {
  const t = scenarioTime(id, timeSec);
  for (const burst of SYNTHETIC_SCENARIOS[id].bursts) {
    if (t >= burst[0] && t < burst[1]) return burst;
  }
  return null;
}

/** Resolution-independent description of one synthetic frame. */
export interface SyntheticScene {
  /** Calm gradient + drifting orb background. */
  calm: boolean;
  /** Orb center (normalized) and radius (fraction of height), when `calm`. */
  orb: { x: number; y: number; r: number };
  /** Full-frame solid fill (overrides `calm`). */
  solid: Rgb | null;
  /** Full-frame checkerboard with a horizontal offset in frame widths. */
  checker: { offset: number } | null;
  /** Normalized rectangle drawn on top. */
  rect: { x: number; y: number; w: number; h: number; color: Rgb } | null;
}

export function syntheticScene(id: SyntheticScenarioId, timeSec: number): SyntheticScene {
  const t = scenarioTime(id, timeSec);
  const scene: SyntheticScene = {
    calm: true,
    orb: {
      x: 0.5 + 0.22 * Math.sin((2 * Math.PI * t) / 10),
      y: 0.55 + 0.08 * Math.cos((2 * Math.PI * t) / 5),
      r: 0.12,
    },
    solid: null,
    checker: null,
    rect: null,
  };
  if (id === 'pan-clean') {
    scene.calm = false;
    scene.checker = { offset: t * PAN_SPEED };
    return scene;
  }
  const burst = activeBurst(id, timeSec);
  if (!burst) return scene;
  const local = t - burst[0];
  const hz = SYNTHETIC_SCENARIOS[id].flashHz;
  switch (id) {
    case 'strobe-8hz':
    case 'slow-pulse':
      scene.calm = false;
      scene.solid = high(hz, local) ? WHITE : BLACK;
      break;
    case 'red-8hz':
      scene.calm = false;
      scene.solid = high(hz, local) ? RED : CYAN;
      break;
    case 'sine-10hz':
      scene.calm = false;
      scene.solid = linearGray(0.5 - 0.5 * Math.cos(2 * Math.PI * hz * local));
      break;
    case 'localized-30':
      scene.rect = { x: 0, y: 0, w: QUADRANT_W, h: QUADRANT_H, color: high(hz, local) ? WHITE : BLACK };
      break;
  }
  return scene;
}

function sceneColorAt(scene: SyntheticScene, u: number, v: number, aspect: number, out: number[]): void {
  let c: Rgb;
  if (scene.rect && u >= scene.rect.x && u < scene.rect.x + scene.rect.w && v >= scene.rect.y && v < scene.rect.y + scene.rect.h) {
    c = scene.rect.color;
  } else if (scene.solid) {
    c = scene.solid;
  } else if (scene.checker) {
    const cx = Math.floor((u + scene.checker.offset) * PAN_CELLS_X);
    const cy = Math.floor(v * PAN_CELLS_Y);
    c = (cx + cy) % 2 === 0 ? WHITE : BLACK;
  } else {
    const dx = (u - scene.orb.x) * aspect;
    const dy = v - scene.orb.y;
    if (dx * dx + dy * dy <= scene.orb.r * scene.orb.r) {
      c = CALM_ORB;
    } else {
      out[0] = CALM_TOP[0] + (CALM_BOTTOM[0] - CALM_TOP[0]) * v;
      out[1] = CALM_TOP[1] + (CALM_BOTTOM[1] - CALM_TOP[1]) * v;
      out[2] = CALM_TOP[2] + (CALM_BOTTOM[2] - CALM_TOP[2]) * v;
      return;
    }
  }
  out[0] = c[0];
  out[1] = c[1];
  out[2] = c[2];
}

export interface RasterOptions {
  width?: number;
  height?: number;
  /** Samples per axis averaged per pixel (box filter, like a browser downscale). Default 1. */
  supersample?: number;
  /** Reuse an output buffer of `width * height * 4` bytes. */
  out?: Uint8ClampedArray;
}

/** CPU rasterizer (Node-safe). Defaults to the 48×27 analysis grid. */
export function renderSyntheticRgba(
  id: SyntheticScenarioId,
  timeSec: number,
  options: RasterOptions = {},
): Uint8ClampedArray {
  const width = options.width ?? GRID_W;
  const height = options.height ?? GRID_H;
  const ss = Math.max(1, Math.floor(options.supersample ?? 1));
  const out = options.out ?? new Uint8ClampedArray(width * height * 4);
  if (out.length !== width * height * 4) throw new RangeError('Output buffer size mismatch');
  const scene = syntheticScene(id, timeSec);
  const aspect = width / height;
  const sample = [0, 0, 0];
  const n = ss * ss;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < ss; sy += 1) {
        for (let sx = 0; sx < ss; sx += 1) {
          sceneColorAt(scene, (x + (sx + 0.5) / ss) / width, (y + (sy + 0.5) / ss) / height, aspect, sample);
          r += sample[0];
          g += sample[1];
          b += sample[2];
        }
      }
      const o = (y * width + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = 255;
    }
  }
  return out;
}

const css = (c: Rgb): string => `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`;

/** Draws a synthetic frame onto any 2D canvas context at `width × height`. */
export function drawSyntheticFrame(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  id: SyntheticScenarioId,
  timeSec: number,
  width: number,
  height: number,
): void {
  const scene = syntheticScene(id, timeSec);
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  if (scene.solid) {
    ctx.fillStyle = css(scene.solid);
    ctx.fillRect(0, 0, width, height);
  } else if (scene.checker) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#fff';
    const cellW = width / PAN_CELLS_X;
    const cellH = height / PAN_CELLS_Y;
    const shift = (scene.checker.offset * PAN_CELLS_X) % 2; // in cells, period of 2
    const rows = Math.ceil(PAN_CELLS_Y);
    for (let row = 0; row < rows; row += 1) {
      for (let col = -2; col < Math.ceil(PAN_CELLS_X) + 2; col += 1) {
        // A cell is white when floor(u*cells + offsetCells) + row is even.
        const cellIndex = col;
        if ((((cellIndex + row) % 2) + 2) % 2 !== 0) continue;
        const x = (cellIndex - shift) * cellW;
        ctx.fillRect(Math.round(x), Math.round(row * cellH), Math.ceil(cellW), Math.ceil(cellH));
      }
    }
  } else {
    const gradient = ctx.createLinearGradient(0, 0, 0, height);
    gradient.addColorStop(0, css(CALM_TOP));
    gradient.addColorStop(1, css(CALM_BOTTOM));
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = css(CALM_ORB);
    ctx.beginPath();
    ctx.arc(scene.orb.x * width, scene.orb.y * height, scene.orb.r * height, 0, Math.PI * 2);
    ctx.fill();
  }
  if (scene.rect) {
    ctx.fillStyle = css(scene.rect.color);
    ctx.fillRect(0, 0, Math.round(scene.rect.w * width), Math.round(scene.rect.h * height));
  }
  ctx.restore();
}

export interface SyntheticFrame {
  index: number;
  /** Source media time (s). */
  mediaTimeSec: number;
  /** Wall-clock timestamp (ms) at the given playback rate: `mediaTime / rate`. */
  timestampMs: number;
  rgba: Uint8ClampedArray;
}

export interface GenerateOptions extends Omit<RasterOptions, 'out'> {
  fps?: number;
  durationSec?: number;
  /** Playback speed; wall-clock timestamps are media time divided by this. Default 1. */
  playbackRate?: number;
  startSec?: number;
}

/** Yields consecutive rasterized frames (fresh buffers) for tests, audits and benchmarks. */
export function* generateSyntheticFrames(
  id: SyntheticScenarioId,
  options: GenerateOptions = {},
): Generator<SyntheticFrame> {
  const fps = options.fps ?? 60;
  const duration = options.durationSec ?? SYNTHETIC_SCENARIOS[id].durationSec;
  const rate = options.playbackRate ?? 1;
  const start = options.startSec ?? 0;
  const count = Math.round(duration * fps);
  for (let index = 0; index < count; index += 1) {
    const mediaTimeSec = start + index / fps;
    yield {
      index,
      mediaTimeSec,
      timestampMs: (mediaTimeSec * 1000) / rate,
      rgba: renderSyntheticRgba(id, mediaTimeSec, options),
    };
  }
}

// ------------------------------------------------------------------ audio markers

/** Media times (s) of each flash onset within one loop, for audible A/V sync checks. */
export function syntheticMarkerTimes(id: SyntheticScenarioId): number[] {
  const scenario = SYNTHETIC_SCENARIOS[id];
  if (scenario.flashHz <= 0) return [];
  const period = 1 / scenario.flashHz;
  const times: number[] = [];
  for (const [start, end] of scenario.bursts) {
    for (let t = start; t < end - 1e-9; t += period) times.push(Number(t.toFixed(6)));
  }
  return times;
}

export interface MarkerOptions {
  toneHz?: number;
  /** Tone length in ms (default 18). */
  clickMs?: number;
  /** Peak amplitude 0..1 (default 0.35). */
  gain?: number;
}

/** Mono PCM for one scenario loop with a short Hann-windowed tone at every flash onset. */
export function synthesizeMarkerPcm(
  id: SyntheticScenarioId,
  sampleRate: number,
  options: MarkerOptions = {},
): Float32Array {
  const toneHz = options.toneHz ?? 1000;
  const length = Math.round(((options.clickMs ?? 18) / 1000) * sampleRate);
  const gain = options.gain ?? 0.35;
  const pcm = new Float32Array(Math.round(SYNTHETIC_SCENARIOS[id].durationSec * sampleRate));
  for (const time of syntheticMarkerTimes(id)) {
    const start = Math.round(time * sampleRate);
    for (let i = 0; i < length && start + i < pcm.length; i += 1) {
      const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, length - 1));
      pcm[start + i] += gain * window * Math.sin((2 * Math.PI * toneHz * i) / sampleRate);
    }
  }
  return pcm;
}

/** Builds a loopable AudioBuffer of the scenario's markers (play it alongside the frames). */
export function createSyntheticMarkerBuffer(
  ctx: BaseAudioContext,
  id: SyntheticScenarioId,
  options: MarkerOptions = {},
): AudioBuffer {
  const pcm = synthesizeMarkerPcm(id, ctx.sampleRate, options);
  const buffer = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
  buffer.getChannelData(0).set(pcm);
  return buffer;
}
