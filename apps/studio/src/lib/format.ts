import {
  HAZARD_SATURATED_RED,
  hazardKindNames,
  type FrameMetrics,
  type HazardKind,
  type HazardLevel,
  type MitigationMode,
  type Preset,
} from '@safeview/web-engine';

export type Tone = 'safe' | 'ramp' | 'damped' | 'hazard' | 'neutral';

export interface Badge {
  label: string;
  tone: Tone;
}

export const MODE_LABELS: Record<MitigationMode, string> = {
  'smart-damp': 'Smart Damp',
  'soft-dim': 'Soft Dim',
  blackout: 'Blackout',
  passthrough: 'Off',
};

export const MODE_ORDER: readonly MitigationMode[] = ['smart-damp', 'soft-dim', 'blackout', 'passthrough'];

export const PRESET_LABELS: Record<Preset, string> = { standard: 'Standard', strict: 'Strict' };

/** Studio lookahead range (ms). The engine accepts 200–650; the UI exposes 250–600. */
export const LOOKAHEAD_MIN = 250;
export const LOOKAHEAD_MAX = 600;
export const LOOKAHEAD_STEP = 25;

export function clampStudioLookahead(ms: number): number {
  if (!Number.isFinite(ms)) return 400;
  const stepped = Math.round(ms / LOOKAHEAD_STEP) * LOOKAHEAD_STEP;
  return Math.min(LOOKAHEAD_MAX, Math.max(LOOKAHEAD_MIN, stepped));
}

/** Flashes per second counted over the trailing 1 s window (luminance or red, whichever is higher). */
export function flashRate(metrics: Pick<FrameMetrics, 'lumFlashes1s' | 'redFlashes1s'> | null | undefined): number {
  if (!metrics) return 0;
  return Math.max(metrics.lumFlashes1s || 0, metrics.redFlashes1s || 0);
}

export function formatRate(rate: number): string {
  return (Number.isFinite(rate) ? rate : 0).toFixed(1);
}

export function levelLabel(level: HazardLevel | number): 'SAFE' | 'CAUTION' | 'HAZARD' {
  return level >= 2 ? 'HAZARD' : level >= 1 ? 'CAUTION' : 'SAFE';
}

export function levelTone(level: HazardLevel | number): Tone {
  return level >= 2 ? 'hazard' : level >= 1 ? 'ramp' : 'safe';
}

/** "Raw: 8.0 flashes/s (HAZARD)" */
export function formatReadout(prefix: string, rate: number, level: number): string {
  return `${prefix}: ${formatRate(rate)} flashes/s (${levelLabel(level)})`;
}

export function hazardKindLabel(kind: HazardKind): string {
  const names = hazardKindNames(kind);
  if (names.length === 0) return 'None';
  return names
    .map((n) => (n === 'luminance' ? 'Luminance' : n === 'saturated-red' ? 'Saturated red' : 'Extended ≥5 s'))
    .join(' + ');
}

export interface BadgeInput {
  mode: MitigationMode;
  dampingStrength: number;
  redDesatStrength: number;
  /** Leading-edge hazard level / kind of the raw stream. */
  rawLevel: number;
  rawKind: HazardKind;
}

/** Envelope strength above which the guard is considered actively mitigating. */
export const DAMP_ENGAGED = 0.05;

/** Live status badge: SAFE / RAMPING / FLASH DAMPED · LUMINANCE / FLASH DAMPED · RED. */
export function guardBadge(input: BadgeInput): Badge {
  const damping = Number.isFinite(input.dampingStrength) ? input.dampingStrength : 0;
  const desat = Number.isFinite(input.redDesatStrength) ? input.redDesatStrength : 0;
  if (input.mode === 'passthrough') {
    return input.rawLevel >= 2
      ? { label: 'UNGUARDED · HAZARD PASSING', tone: 'hazard' }
      : { label: 'UNGUARDED', tone: 'neutral' };
  }
  if (damping >= DAMP_ENGAGED || desat >= DAMP_ENGAGED) {
    const red = desat >= DAMP_ENGAGED || (input.rawKind & HAZARD_SATURATED_RED) !== 0;
    return { label: red ? 'FLASH DAMPED · RED' : 'FLASH DAMPED · LUMINANCE', tone: 'damped' };
  }
  if (damping > 0.001 || desat > 0.001 || input.rawLevel >= 1) return { label: 'RAMPING', tone: 'ramp' };
  return { label: 'SAFE', tone: 'safe' };
}

export function formatSeconds(sec: number, digits = 1): string {
  return `${(Number.isFinite(sec) ? sec : 0).toFixed(digits)} s`;
}

export function formatPercent(value: number, digits = 1): string {
  return `${(Number.isFinite(value) ? value : 0).toFixed(digits)}%`;
}

export interface SparkOptions {
  width: number;
  height: number;
  /** Value mapped to the top edge. */
  max: number;
  min?: number;
  /** Total slots across the width (defaults to values.length); newest value sits at the right edge. */
  slots?: number;
}

/** SVG path for a left-to-right sparkline; values are clamped into [min, max] and non-finite samples create gaps. */
export function sparkPath(values: ArrayLike<number>, options: SparkOptions): string {
  const n = values.length;
  if (n === 0) return '';
  const min = options.min ?? 0;
  const span = options.max - min || 1;
  const slots = Math.max(options.slots ?? n, n);
  const dx = slots > 1 ? options.width / (slots - 1) : 0;
  const offset = slots - n;
  let d = '';
  let drawing = false;
  for (let i = 0; i < n; i += 1) {
    const raw = Number(values[i]);
    if (!Number.isFinite(raw)) {
      drawing = false;
      continue;
    }
    const v = Math.min(Math.max(raw, min), options.max);
    const x = (offset + i) * dx;
    const y = options.height - ((v - min) / span) * options.height;
    d += `${drawing ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
    drawing = true;
  }
  return d;
}

/** Closed area version of `sparkPath` (down to the baseline). */
export function sparkArea(values: ArrayLike<number>, options: SparkOptions): string {
  const line = sparkPath(values, options);
  if (!line) return '';
  const slots = Math.max(options.slots ?? values.length, values.length);
  const dx = slots > 1 ? options.width / (slots - 1) : 0;
  const x0 = (slots - values.length) * dx;
  return `${line}L${options.width.toFixed(1)} ${options.height}L${x0.toFixed(1)} ${options.height}Z`;
}
