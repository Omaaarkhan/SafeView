import { SYNTHETIC_SCENARIOS, type SyntheticScenarioId } from '@safeview/web-engine';

export interface StudioScenario {
  id: SyntheticScenarioId;
  label: string;
  /** Short technical tag shown under the pill. */
  tag: string;
  /** Expected verdict at 1× (from the engine's scenario table). */
  expect: 'hazard' | 'clean' | 'rate-dependent';
  note: string;
}

/** Studio presentation order and copy for the engine's six synthetic scenarios. */
export const STUDIO_SCENARIOS: readonly StudioScenario[] = [
  {
    id: 'strobe-8hz',
    label: '8 Hz White Strobe',
    tag: 'Full-frame · luminance',
    expect: 'hazard',
    note: 'Black/white bursts at 8 flashes/s: well past the 3 flashes/s limit. Smart Damp slew-limits each pixel so the scene stays visible without flashing.',
  },
  {
    id: 'red-8hz',
    label: '8 Hz Isoluminant Red/Cyan',
    tag: 'Saturated red',
    expect: 'hazard',
    note: 'Red/cyan alternation with almost no luminance change. Luminance-only detectors miss it; the red-flash rule catches it and desaturates toward linear Y.',
  },
  {
    id: 'sine-10hz',
    label: '10 Hz Smooth Sine Ramp',
    tag: 'No hard edges',
    expect: 'hazard',
    note: 'Smooth 10 Hz sinusoidal modulation. There is no frame-to-frame step, but each swing crosses the threshold, so it still counts.',
  },
  {
    id: 'localized-30',
    label: '30% Localized Quadrant',
    tag: '30.1% of frame',
    expect: 'hazard',
    note: 'An 8 Hz strobe confined to the top-left 26×15 tiles. It exceeds the 25% area rule, so the guard engages. Turn on the heatmap to see where.',
  },
  {
    id: 'pan-clean',
    label: 'Fast Checkerboard Pan (Clean)',
    tag: 'Motion, not flashing',
    expect: 'clean',
    note: 'A high-contrast checkerboard panning at speed. Local transitions are incoherent, so the guard must never trigger. This is the false-positive control.',
  },
  {
    id: 'slow-pulse',
    label: '2.2 Hz Slow Pulse',
    tag: 'Rate-dependent',
    expect: 'rate-dependent',
    note: 'A full-frame 2.2 Hz pulse is safe at 1×. Switch to 2× and it becomes 4.4 flashes/s of wall-clock time, so it is caught and damped.',
  },
];

export function studioScenario(id: SyntheticScenarioId): StudioScenario {
  return STUDIO_SCENARIOS.find((s) => s.id === id) ?? STUDIO_SCENARIOS[0];
}

/** Whether the scenario is expected to violate the standard preset at `speed`. */
export function expectedHazard(id: SyntheticScenarioId, speed: number): boolean {
  const s = SYNTHETIC_SCENARIOS[id];
  return s.hazardous || (s.hazardousAtRate !== undefined && speed >= s.hazardousAtRate);
}
