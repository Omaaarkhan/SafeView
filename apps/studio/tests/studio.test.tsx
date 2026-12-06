import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App';
import { Timeline } from '../src/audit/Timeline';
import { AuditSeries, binTimeline } from '../src/lib/audit';

let container: HTMLDivElement;
let root: Root;

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

function $(selector: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`Missing ${selector}`);
  return el;
}

function buttonIn(groupTestId: string, label: string): HTMLButtonElement {
  const group = $(`[data-testid="${groupTestId}"]`);
  const button = Array.from(group.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
  if (!button) throw new Error(`No "${label}" button in ${groupTestId}`);
  return button;
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
  });
}

beforeEach(async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<App />);
  });
  await waitFor(() => $('[data-testid="live-workspace"]').dataset.engine === 'ready');
});

/** The demo is the second tab; its tests start there. */
async function openDemo(): Promise<void> {
  await click($('#tab-live'));
}

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const gate = () => container.querySelector<HTMLElement>('[data-testid="flash-warning"]');
const playLabel = () => $('[data-testid="play-toggle"]').getAttribute('aria-label');
const pressed = (testId: string) => $(`[data-testid="${testId}"]`).getAttribute('aria-pressed');

describe('Studio shell', () => {
  it('opens on the video check, with the demo behind the second tab', async () => {
    expect($('#tab-audit').getAttribute('aria-pressed')).toBe('true');
    expect($('#panel-audit').hidden).toBe(false);
    expect($('#panel-live').hidden).toBe(true);
    expect($('[data-testid="dropzone"]').textContent).toContain('Check a video');
    const tabs = Array.from(container.querySelectorAll('nav button[id]')).map((b) => b.id);
    expect(tabs).toEqual(['tab-audit', 'tab-live']);
    await openDemo();
    expect($('#panel-live').hidden).toBe(false);
    expect($('#panel-audit').hidden).toBe(true);
    expect($('[data-testid="more"]').hidden).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows the privacy note and keeps the check button disabled until a video is chosen', async () => {
    expect($('[data-testid="privacy-note"]').textContent).toContain('never leaves this device');
    expect(($('[data-testid="start-scan"]') as HTMLButtonElement).disabled).toBe(true);
    expect(buttonIn('audit-fps', '60 fps').getAttribute('aria-pressed')).toBe('true');
    await click(buttonIn('audit-fps', '30'));
    expect(buttonIn('audit-fps', '30').getAttribute('aria-pressed')).toBe('true');
    await click($('[data-testid="audit-preset"]'));
    expect(pressed('audit-preset')).toBe('true');
  });

  it('rejects files that are not video', async () => {
    const input = $('[data-testid="file-input"]') as HTMLInputElement;
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('does not look like a video');
  });

  it('renders luminance and flash-rate paths across sparse bins on short clips', async () => {
    const series = new AuditSeries();
    for (let i = 0; i < 60; i += 1) {
      series.push(i / 30, {
        meanLuma: i % 2 === 0 ? 0.1 : 0.8,
        lumFlashes1s: i >= 20 ? 6 : 0,
        redFlashes1s: 0,
        riskScore: i >= 20 ? 0.9 : 0,
        hazardLevel: i >= 20 ? 2 : 0,
      });
    }
    const bins = binTimeline(series, 2, 240);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tlRoot = createRoot(host);
    try {
      await act(async () => {
        tlRoot.render(
          <Timeline
            bins={bins}
            durationSec={2}
            windows={[]}
            selected={null}
            scannedFraction={1}
            limit={3}
            onSeek={() => {}}
            onSelectWindow={() => {}}
            playheadRef={createRef<SVGLineElement>()}
          />,
        );
      });
      const meanD = host.querySelector('.tl-mean')?.getAttribute('d') ?? '';
      const rateD = host.querySelector('.tl-rate')?.getAttribute('d') ?? '';
      expect(meanD.split('L').length).toBeGreaterThan(30);
      expect(rateD.split('L').length).toBeGreaterThan(30);
    } finally {
      await act(async () => tlRoot.unmount());
      host.remove();
    }
  });
});

describe('Demo', () => {
  beforeEach(openDemo);

  it('starts paused and plays nothing until the flashing warning is answered', async () => {
    expect(playLabel()).toBe('Play');
    expect(container.querySelector('[data-testid="intro"]')).not.toBeNull();
    expect(gate()).toBeNull();

    await click($('[data-testid="start-demo"]'));
    expect(gate()?.getAttribute('role')).toBe('alertdialog');
    expect(gate()?.textContent).toContain('This demo flashes');
    expect(gate()?.textContent).toContain('photosensitive epilepsy');
    expect(playLabel()).toBe('Play');

    await click($('[data-testid="warning-cancel"]'));
    expect(gate()).toBeNull();
    expect(playLabel()).toBe('Play');

    await click($('[data-testid="play-toggle"]'));
    await click($('[data-testid="warning-continue-safe"]'));
    expect(gate()).toBeNull();
    expect(playLabel()).toBe('Pause');
    expect(container.querySelector('[data-testid="intro"]')).toBeNull();
    expect($('[data-testid="stage"]').dataset.raw).toBe('false');
    expect(pressed('raw-toggle')).toBe('false');
  });

  it('can start with the unprotected video alongside, and hide it again', async () => {
    await click($('[data-testid="start-demo"]'));
    await click($('[data-testid="warning-continue-raw"]'));
    expect(playLabel()).toBe('Pause');
    expect($('[data-testid="stage"]').dataset.raw).toBe('true');
    expect(container.querySelector('[role="slider"]')).not.toBeNull();

    await click($('[data-testid="raw-toggle"]'));
    expect($('[data-testid="stage"]').dataset.raw).toBe('false');
    // Already agreed once, so it comes back without asking again.
    await click($('[data-testid="raw-toggle"]'));
    expect(gate()).toBeNull();
    expect($('[data-testid="stage"]').dataset.raw).toBe('true');
  });

  it('asks again before showing unprotected video after a guarded-only start', async () => {
    await click($('[data-testid="play-toggle"]'));
    await click($('[data-testid="warning-continue-safe"]'));

    await click($('[data-testid="raw-toggle"]'));
    expect(gate()?.textContent).toContain('Show the unprotected video?');
    await click($('[data-testid="warning-cancel"]'));
    expect($('[data-testid="stage"]').dataset.raw).toBe('false');

    await click($('[data-testid="raw-toggle"]'));
    await click($('[data-testid="warning-continue-raw"]'));
    expect($('[data-testid="stage"]').dataset.raw).toBe('true');
  });

  it('treats turning the guard off as showing unprotected video', async () => {
    await click(buttonIn('mode', 'blackout'));
    expect(buttonIn('mode', 'blackout').getAttribute('aria-pressed')).toBe('true');

    await click(buttonIn('mode', 'off'));
    expect(gate()).not.toBeNull();
    expect(buttonIn('mode', 'off').getAttribute('aria-pressed')).toBe('false');
    await click($('[data-testid="warning-cancel"]'));
    expect(buttonIn('mode', 'blackout').getAttribute('aria-pressed')).toBe('true');

    await click(buttonIn('mode', 'off'));
    await click($('[data-testid="warning-continue-raw"]'));
    expect(buttonIn('mode', 'off').getAttribute('aria-pressed')).toBe('true');
  });

  it('offers six test videos, and double speed only for the slow pulse', async () => {
    const keys = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-scenario]'));
    expect(keys.map((k) => k.textContent)).toEqual(['strobe', 'red', 'sine', 'corner', 'pan', 'pulse']);
    expect(container.querySelector('[data-scenario][aria-pressed="true"]')?.getAttribute('data-scenario')).toBe('strobe-8hz');
    expect(container.querySelector('[data-testid="speed"]')).toBeNull();

    await click($('[data-scenario="slow-pulse"]'));
    expect($('[data-scenario="slow-pulse"]').getAttribute('aria-pressed')).toBe('true');
    expect($('[data-scenario="strobe-8hz"]').getAttribute('aria-pressed')).toBe('false');
    expect(playLabel()).toBe('Play');
    await click($('[data-testid="speed"]'));
    expect(pressed('speed')).toBe('true');
  });

  it('toggles pause, the hazard map, pixels, and the extra settings', async () => {
    await click($('[data-testid="play-toggle"]'));
    await click($('[data-testid="warning-continue-safe"]'));
    await click($('[data-testid="play-toggle"]'));
    expect(playLabel()).toBe('Play');
    await click($('[data-testid="play-toggle"]'));
    expect(gate()).toBeNull();
    expect(playLabel()).toBe('Pause');

    await click($('[data-testid="heatmap-toggle"]'));
    expect(pressed('heatmap-toggle')).toBe('true');
    await click($('[data-testid="pixels-toggle"]'));
    expect($('[data-testid="stage"]').dataset.pixels).toBe('true');

    await click($('[data-testid="more-toggle"]'));
    expect($('[data-testid="more"]').hidden).toBe(false);
    await click($('[data-testid="preset"]'));
    expect(pressed('preset')).toBe('true');
    const range = $('[data-testid="lookahead"]') as HTMLInputElement;
    expect(range.min).toBe('250');
    expect(range.max).toBe('600');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(range, '550');
      range.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect($('[data-testid="lookahead-value"]').textContent).toBe('550 ms');
  });

  it('measures the guarded output: a hazardous strobe goes in, a safe picture comes out', async () => {
    await click($('[data-testid="start-demo"]'));
    await click($('[data-testid="warning-continue-safe"]'));
    await waitFor(() => $('[data-testid="raw-readout"]').dataset.level === 'HAZARD', 15_000);
    expect(Number($('[data-testid="proof-raw"]').textContent)).toBeGreaterThan(3);
    expect(Number($('[data-testid="proof-guarded"]').textContent)).toBeLessThanOrEqual(3);
    expect($('[data-testid="guard-state"]').textContent).not.toBe('hazard');
  });
});
