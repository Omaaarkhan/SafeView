import { SYNTHETIC_SCENARIO_IDS } from '@safeview/web-engine';
import { describe, expect, it } from 'vitest';
import {
  clampStudioLookahead,
  flashRate,
  formatReadout,
  guardBadge,
  hazardKindLabel,
  levelLabel,
  sparkArea,
  sparkPath,
} from '../src/lib/format';
import { STUDIO_SCENARIOS, expectedHazard, studioScenario } from '../src/lib/scenarios';

describe('readout formatting', () => {
  it('formats the closed-loop proof line', () => {
    expect(formatReadout('Raw', 8, 2)).toBe('Raw: 8.0 flashes/s (HAZARD)');
    expect(formatReadout('Guarded', 0, 0)).toBe('Guarded: 0.0 flashes/s (SAFE)');
    expect(formatReadout('Raw', Number.NaN, 1)).toBe('Raw: 0.0 flashes/s (CAUTION)');
  });

  it('takes the higher of luminance and red flash counts', () => {
    expect(flashRate({ lumFlashes1s: 3, redFlashes1s: 7 })).toBe(7);
    expect(flashRate(null)).toBe(0);
    expect(levelLabel(2)).toBe('HAZARD');
  });

  it('labels hazard kinds', () => {
    expect(hazardKindLabel(0)).toBe('None');
    expect(hazardKindLabel(1 | 2)).toBe('Luminance + Saturated red');
    expect(hazardKindLabel(4)).toBe('Extended ≥5 s');
  });

  it('clamps and snaps lookahead to the 250–600 ms slider', () => {
    expect(clampStudioLookahead(400)).toBe(400);
    expect(clampStudioLookahead(412)).toBe(400);
    expect(clampStudioLookahead(100)).toBe(250);
    expect(clampStudioLookahead(900)).toBe(600);
    expect(clampStudioLookahead(Number.NaN)).toBe(400);
  });
});

describe('guardBadge', () => {
  const base = { mode: 'smart-damp' as const, dampingStrength: 0, redDesatStrength: 0, rawLevel: 0, rawKind: 0 };

  it('is SAFE when idle', () => {
    expect(guardBadge(base)).toEqual({ label: 'SAFE', tone: 'safe' });
  });
  it('is RAMPING while risk rises or the envelope releases', () => {
    expect(guardBadge({ ...base, rawLevel: 1 }).label).toBe('RAMPING');
    expect(guardBadge({ ...base, dampingStrength: 0.02 }).label).toBe('RAMPING');
  });
  it('reports luminance vs red damping', () => {
    expect(guardBadge({ ...base, dampingStrength: 0.8, rawKind: 1 }).label).toBe('FLASH DAMPED · LUMINANCE');
    expect(guardBadge({ ...base, dampingStrength: 0.8, redDesatStrength: 0.7, rawKind: 2 }).label).toBe('FLASH DAMPED · RED');
  });
  it('flags an unguarded hazard in Off mode', () => {
    expect(guardBadge({ ...base, mode: 'passthrough', rawLevel: 2 }).tone).toBe('hazard');
    expect(guardBadge({ ...base, mode: 'passthrough' }).label).toBe('UNGUARDED');
  });
});

describe('sparklines', () => {
  it('right-aligns values inside the slot window and clamps to the range', () => {
    const d = sparkPath([0, 0.5, 2], { width: 100, height: 10, max: 1, slots: 5 });
    expect(d).toBe('M50.0 10.0L75.0 5.0L100.0 0.0');
  });
  it('builds a closed area and creates gaps for non-finite samples', () => {
    const d = sparkArea([1, 1], { width: 10, height: 4, max: 1 });
    expect(d.startsWith('M0.0 0.0L10.0 0.0')).toBe(true);
    expect(d.endsWith('Z')).toBe(true);
    expect(sparkPath([], { width: 10, height: 4, max: 1 })).toBe('');
    expect(sparkPath([Number.NaN, Number.NaN], { width: 10, height: 4, max: 1 })).toBe('');
    expect(sparkPath([0, Number.NaN, 1], { width: 100, height: 10, max: 1 })).toBe('M0.0 10.0M100.0 0.0');
  });
});

describe('scenario catalogue', () => {
  it('covers all six engine scenarios with studio labels', () => {
    expect(STUDIO_SCENARIOS.map((s) => s.id).sort()).toEqual([...SYNTHETIC_SCENARIO_IDS].sort());
    expect(STUDIO_SCENARIOS.map((s) => s.label)).toEqual([
      '8 Hz White Strobe',
      '8 Hz Isoluminant Red/Cyan',
      '10 Hz Smooth Sine Ramp',
      '30% Localized Quadrant',
      'Fast Checkerboard Pan (Clean)',
      '2.2 Hz Slow Pulse',
    ]);
    expect(studioScenario('pan-clean').expect).toBe('clean');
  });
  it('knows the slow pulse only becomes hazardous at 2×', () => {
    expect(expectedHazard('slow-pulse', 1)).toBe(false);
    expect(expectedHazard('slow-pulse', 2)).toBe(true);
    expect(expectedHazard('pan-clean', 2)).toBe(false);
    expect(expectedHazard('strobe-8hz', 1)).toBe(true);
  });
});
