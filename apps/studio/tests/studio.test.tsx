import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App';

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
  // Both WASM cores loaded and the engine attached.
  await waitFor(() => !container.textContent?.includes('Loading WASM core'));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('Studio shell', () => {
  it('renders both workspaces with Live Guard selected by default', () => {
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.querySelector('.tab__label')?.textContent)).toEqual(['Live Guard', 'File Auditor']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect($('#panel-live').hidden).toBe(false);
    expect($('#panel-audit').hidden).toBe(true);
    expect($('[data-testid="live-workspace"]')).toBeTruthy();
    expect($('[data-testid="auditor-workspace"]')).toBeTruthy();
    expect($('[data-testid="methodology"]').textContent).toContain('ITU-R BT.1702-3');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('switches to the File Auditor with its privacy note and disabled scan', async () => {
    await click($('#tab-audit'));
    expect($('#panel-audit').hidden).toBe(false);
    expect($('#panel-live').hidden).toBe(true);
    expect($('[data-testid="privacy-note"]').textContent).toContain('Files never leave your device');
    expect(($('[data-testid="start-scan"]') as HTMLButtonElement).disabled).toBe(true);
    expect(buttonIn('audit-fps', '60').getAttribute('aria-pressed')).toBe('true');
    await click(buttonIn('audit-fps', '30'));
    expect(buttonIn('audit-fps', '30').getAttribute('aria-pressed')).toBe('true');
    await click(buttonIn('audit-preset', 'Strict'));
    expect(buttonIn('audit-preset', 'Strict').getAttribute('aria-pressed')).toBe('true');
  });

  it('rejects non-video files in the auditor', async () => {
    await click($('#tab-audit'));
    const input = $('[data-testid="file-input"]') as HTMLInputElement;
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('does not look like a video');
  });
});

describe('Live Guard workspace', () => {
  it('shows six scenario pills and switches scenario', async () => {
    const pills = Array.from(container.querySelectorAll<HTMLButtonElement>('.pill'));
    expect(pills).toHaveLength(6);
    expect(container.querySelector('.pill[aria-pressed="true"]')?.getAttribute('data-scenario')).toBe('strobe-8hz');

    await click($('[data-scenario="pan-clean"]'));
    expect($('[data-scenario="pan-clean"]').getAttribute('aria-pressed')).toBe('true');
    expect($('[data-scenario="strobe-8hz"]').getAttribute('aria-pressed')).toBe('false');
    expect($('[data-testid="scenario-note"]').textContent).toContain('Fast Checkerboard Pan (Clean)');
    expect($('[data-testid="scenario-note"]').textContent).toContain('Expected: clean');
  });

  it('speed toggle flips the slow-pulse expectation from clean to hazard', async () => {
    await click($('[data-scenario="slow-pulse"]'));
    expect($('[data-testid="scenario-note"]').textContent).toContain('Expected at 1×: clean');
    await click(buttonIn('speed', '2×'));
    expect(buttonIn('speed', '2×').getAttribute('aria-pressed')).toBe('true');
    expect(buttonIn('speed', '1×').getAttribute('aria-pressed')).toBe('false');
    expect($('[data-testid="scenario-note"]').textContent).toContain('Expected at 2×: hazard');
  });

  it('mode switching updates the guarded panel and veils it when mitigation is off', async () => {
    await click(buttonIn('mode', 'Blackout'));
    expect(buttonIn('mode', 'Blackout').getAttribute('aria-pressed')).toBe('true');
    expect($('.panel--out .panel__meta').textContent).toContain('Blackout');
    expect(container.querySelector('[data-testid="out-veil"]')).toBeNull();

    await click(buttonIn('mode', 'Off'));
    expect($('.panel--out .panel__meta').textContent).toContain('Off');
    expect(container.querySelector('[data-testid="out-veil"]')).not.toBeNull();
  });

  it('veils the raw source until the viewer opts in', async () => {
    expect(container.querySelector('[data-testid="raw-veil"]')).not.toBeNull();
    await click($('[data-testid="reveal-toggle"]'));
    expect(container.querySelector('[data-testid="raw-veil"]')).toBeNull();
  });

  it('toggles play/pause, heatmap, split view and lookahead', async () => {
    const play = $('[data-testid="play-toggle"]');
    const before = play.getAttribute('aria-label');
    await click(play);
    expect(play.getAttribute('aria-label')).not.toBe(before);

    const heat = $('[data-testid="heatmap-toggle"]');
    expect(heat.getAttribute('aria-checked')).toBe('false');
    await click(heat);
    expect(heat.getAttribute('aria-checked')).toBe('true');

    await click(buttonIn('view', 'Wipe'));
    expect($('[data-testid="stage"]').dataset.view).toBe('wipe');
    expect(container.querySelector('[role="slider"][aria-label="Split position"]')).not.toBeNull();

    const range = $('[data-testid="lookahead"]') as HTMLInputElement;
    expect(range.min).toBe('250');
    expect(range.max).toBe('600');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(range, '550');
      range.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(range.value).toBe('550');
    expect($('.panel--out .panel__meta').textContent).toContain('+550 ms');
  });

  it('renders the closed-loop proof readout and telemetry strip', async () => {
    await waitFor(() => /Raw: \d+\.\d flashes\/s/.test($('[data-testid="proof-raw"]').textContent ?? ''));
    expect($('[data-testid="proof-guarded"]').textContent).toMatch(/^Guarded: (warming up|\d+\.\d flashes\/s \((SAFE|CAUTION|HAZARD)\))$/);
    expect($('[data-testid="guard-badge"]').textContent).toMatch(/SAFE|RAMPING|FLASH DAMPED|UNGUARDED/);
    expect(container.querySelectorAll('[data-testid="telemetry"] .lane')).toHaveLength(3);
  });
});
