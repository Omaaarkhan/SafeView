/**
 * Constants mirrored exactly from `crates/safeview-core` (lib.rs / mitigation.rs).
 * Keep these in lockstep with the Rust reference implementation.
 */

/** Analysis grid width (`GRID_W`). */
export const GRID_W = 48;
/** Analysis grid height (`GRID_H`). */
export const GRID_H = 27;
/** Number of analysis tiles (`TILES`). */
export const TILES = GRID_W * GRID_H;
/** Byte length of one RGBA analysis frame (`INPUT_LEN` = 5,184 B). */
export const INPUT_LEN = TILES * 4;
/** Length of the metrics ABI array (`Metrics::to_abi_array`). */
export const METRICS_LEN = 16;

/** Hazard-kind bit: general luminance flashes (`LUMINANCE`). */
export const HAZARD_LUMINANCE = 1;
/** Hazard-kind bit: saturated-red transitions (`SATURATED_RED`). */
export const HAZARD_SATURATED_RED = 2;
/** Hazard-kind bit: an active episode lasting at least 5 s (`EXTENDED`). */
export const HAZARD_EXTENDED = 4;

/** Envelope attack time constant in ms (`ATTACK_MS`): 0 → 1 strength ramps over 65 ms. */
export const ATTACK_MS = 65.0;
/** Envelope release time constant in ms (`RELEASE_MS`): 1 → 0 strength ramps over 450 ms. */
export const RELEASE_MS = 450.0;
/** Upper bound the analyzer accepts for its risk projection horizon (`MAX_LOOKAHEAD_MS`). */
export const MAX_LOOKAHEAD_MS = 5000.0;
/** Flash-history window (`transition::WINDOW_MS`). */
export const WINDOW_MS = 1000.0;

/** Luminance slew limit at full damping (`max_luma_slew(1.0)`). */
export const MIN_LUMA_SLEW = 0.03;
/** Anchored excursion limit at full damping (`MAX_ANCHORED_EXCURSION`). */
export const MAX_ANCHORED_EXCURSION = 0.024;

/** Rec. 709 luminance coefficients (`color::LUMA`). */
export const LUMA_COEFFICIENTS: readonly [number, number, number] = [0.2126, 0.7152, 0.0722];

/** Browser lookahead bounds and default. */
export const MIN_LOOKAHEAD_MS = 200;
export const MAX_BROWSER_LOOKAHEAD_MS = 650;
export const DEFAULT_LOOKAHEAD_MS = 400;
/** Hard safety cap on buffered frames so GPU memory can never leak. */
export const MAX_QUEUED_FRAMES = 64;

/** Timestamp tolerance used by the Rust pipeline. */
export const TIME_EPSILON_MS = 1e-6;

/** `approach()` from lib.rs: asymmetric linear envelope toward `target`. */
export function approach(current: number, target: number, dtMs: number): number {
  if (target >= current) {
    return Math.min(current + dtMs / ATTACK_MS, target);
  }
  return Math.max(current - dtMs / RELEASE_MS, target);
}

/** `max_luma_slew()` from lib.rs: per-frame linear luminance step limit for a damping strength. */
export function maxLumaSlew(strength: number): number {
  return 1.0 + (MIN_LUMA_SLEW - 1.0) * strength;
}

/** `MAX_ANCHORED_EXCURSION` interpolation from mitigation.rs. */
export function anchoredExcursion(strength: number): number {
  return 1.0 + (MAX_ANCHORED_EXCURSION - 1.0) * strength;
}

/** `unit()` from mitigation.rs: clamp to [0, 1], mapping non-finite values to 0. */
export function unit(value: number): number {
  return Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) : 0;
}

export function clampLookaheadMs(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_LOOKAHEAD_MS;
  return Math.min(Math.max(ms, MIN_LOOKAHEAD_MS), MAX_BROWSER_LOOKAHEAD_MS);
}
