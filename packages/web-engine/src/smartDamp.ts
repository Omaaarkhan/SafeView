import { LUMA_COEFFICIENTS, anchoredExcursion, maxLumaSlew, unit } from './constants.js';

/** `color::SRGB_TO_LINEAR`: 8-bit sRGB → linear light. */
export const SRGB_TO_LINEAR: Float32Array = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i += 1) {
    const s = i / 255;
    table[i] = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }
  return table;
})();

/** `color::encode_srgb`: linear light → 8-bit sRGB (rounded, clamped). */
export function encodeSrgb(linear: number): number {
  const srgb = linear <= 0.0031308 ? linear * 12.92 : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
  return Math.round(Math.min(Math.max(srgb, 0), 1) * 255);
}

export function linearToSrgbUnit(linear: number): number {
  return linear <= 0.0031308 ? linear * 12.92 : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
}

export function srgbUnitToLinear(s: number): number {
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

const [KR, KG, KB] = LUMA_COEFFICIENTS;

function pixelLuma(rgba: ArrayLike<number>, offset: number): number {
  return (
    KR * SRGB_TO_LINEAR[rgba[offset]] +
    KG * SRGB_TO_LINEAR[rgba[offset + 1]] +
    KB * SRGB_TO_LINEAR[rgba[offset + 2]]
  );
}

/**
 * CPU port of `SmartDampFilter` (mitigation.rs) for arbitrary RGBA buffers. It is the
 * reference the WebGL2 shader implements per pixel, and is used by tests to prove the
 * planned envelope removes hazards from the delayed stream.
 */
export class SmartDampCpu {
  private previous: Uint8ClampedArray | null = null;
  private anchorLuma: Float32Array;
  private wasDamping = false;

  constructor(readonly pixelCount: number) {
    this.anchorLuma = new Float32Array(pixelCount);
  }

  flushCut(): void {
    this.previous = null;
    this.wasDamping = false;
  }

  get isDamping(): boolean {
    return this.wasDamping;
  }

  filterFrame(
    input: ArrayLike<number>,
    output: Uint8Array | Uint8ClampedArray,
    dampingStrength: number,
    redDesatStrength: number,
  ): void {
    const length = this.pixelCount * 4;
    if (input.length !== length || output.length !== length) {
      throw new RangeError(`SmartDampCpu expects ${length}-byte RGBA buffers`);
    }
    const strength = unit(dampingStrength);
    const desaturation = unit(redDesatStrength);
    if (strength === 0 && desaturation === 0) {
      for (let i = 0; i < length; i += 1) output[i] = input[i];
      this.storePrevious(output);
      this.wasDamping = false;
      return;
    }

    const previous: ArrayLike<number> = this.previous ?? input;
    const slew = maxLumaSlew(strength);
    const excursion = anchoredExcursion(strength);
    const rgb = [0, 0, 0];
    for (let index = 0, o = 0; index < this.pixelCount; index += 1, o += 4) {
      const previousLuma = pixelLuma(previous, o);
      if (!this.wasDamping) this.anchorLuma[index] = previousLuma;

      rgb[0] = SRGB_TO_LINEAR[input[o]];
      rgb[1] = SRGB_TO_LINEAR[input[o + 1]];
      rgb[2] = SRGB_TO_LINEAR[input[o + 2]];
      const y = KR * rgb[0] + KG * rgb[1] + KB * rgb[2];
      for (let c = 0; c < 3; c += 1) rgb[c] += (y - rgb[c]) * desaturation;

      const anchor = this.anchorLuma[index];
      let target = Math.min(Math.max(y, anchor - excursion), anchor + excursion);
      target = Math.min(Math.max(target, previousLuma - slew), previousLuma + slew);
      for (let c = 0; c < 3; c += 1) {
        const channel = rgb[c];
        let linear: number;
        if (target < y) linear = channel * (target / y);
        else if (y < 1) linear = channel + (1 - channel) * ((target - y) / (1 - y));
        else linear = channel;
        output[o + c] = encodeSrgb(linear);
      }
      output[o + 3] = input[o + 3];
    }
    this.storePrevious(output);
    this.wasDamping = true;
  }

  private storePrevious(frame: ArrayLike<number>): void {
    if (!this.previous) this.previous = new Uint8ClampedArray(this.pixelCount * 4);
    this.previous.set(frame as ArrayLike<number>);
  }
}
