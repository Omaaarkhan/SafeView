import { SYNTHETIC_SCENARIOS, type SyntheticScenarioId } from '@safeview/web-engine';

export interface StudioScenario {
  id: SyntheticScenarioId;
  label: string;
  /** Short technical tag used for tooltips & secondary metadata. */
  tag: string;
  /** Expected verdict at 1× (from the engine's scenario table). */
  expect: 'hazard' | 'clean' | 'rate-dependent';
  note: string;
}

/** Studio presentation order and copy for the engine's six synthetic scenarios. */
export const STUDIO_SCENARIOS: readonly StudioScenario[] = [
  {
    id: 'strobe-8hz',
    label: '8 Hz Strobe',
    tag: 'Full-frame luminance',
    expect: 'hazard',
    note: '8 flashes/s black/white bursts—past the 3/s limit. Smart Damp slew-limits luminance so the scene stays visible without flashing.',
  },
  {
    id: 'red-8hz',
    label: 'Red / Cyan 8 Hz',
    tag: 'Saturated red',
    expect: 'hazard',
    note: 'Isoluminant red/cyan alternation with almost no brightness swing. Caught by the CIE UCS saturated-red rule and desaturated smoothly.',
  },
  {
    id: 'sine-10hz',
    label: '10 Hz Sine',
    tag: 'Smooth ramp',
    expect: 'hazard',
    note: 'Smooth 10 Hz sinusoidal wave with no hard frame cuts—each peak-to-trough swing still crosses the flash threshold.',
  },
  {
    id: 'localized-30',
    label: '30% Quadrant',
    tag: 'Localized strobe',
    expect: 'hazard',
    note: '8 Hz strobe confined to the top-left 30% quadrant, exceeding the 25% area rule. Toggle Heatmap to inspect active tiles.',
  },
  {
    id: 'pan-clean',
    label: 'Checkerboard Pan',
    tag: 'Clean control',
    expect: 'clean',
    note: 'High-contrast camera pan. Local polarity changes cancel out, so SafeView stays silent—false-positive control.',
  },
  {
    id: 'slow-pulse',
    label: '2.2 Hz Pulse',
    tag: 'Rate-dependent',
    expect: 'rate-dependent',
    note: 'Safe at 1× (2.2 flashes/s). Switch playback speed to 2× (4.4 flashes/s wall-clock) to watch the guard engage.',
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
