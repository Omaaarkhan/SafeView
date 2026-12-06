import { extension } from './browser';
import { createTabSnapshot, isRecord, type ExtensionMessage, type MessageError, type TabGuardSnapshot } from './messages';
import { isMode, isPreset, normalizeSettings, SETTINGS_KEYS, type Settings, type SettingsUpdate } from './settings';

function element<T extends HTMLElement | SVGElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as unknown as T;
}

const enabled = element<HTMLInputElement>('enabled');
const sitePaused = element<HTMLInputElement>('site-paused');
const modes = document.querySelectorAll<HTMLInputElement>('input[name="mode"]');
const preset = element<HTMLSelectElement>('preset');
const lookahead = element<HTMLInputElement>('lookahead');
const lookaheadValue = element<HTMLOutputElement>('lookahead-value');
const showBadge = element<HTMLInputElement>('show-badge');
const notice = element('notice');
let settings: Settings = normalizeSettings();
let currentTab: chrome.tabs.Tab | undefined;
let currentHost: string | null = null;
let pendingUpdates = 0;
let requestVersion = 0;
let readerBusy = false;

function formatStatus(snapshot: TabGuardSnapshot): string {
  switch (snapshot.status) {
    case 'disabled': return snapshot.enabled && snapshot.sitePaused ? 'Paused on this site' : 'SafeView is off';
    case 'no-video': return 'No video on page';
    case 'drm-blocked': return 'Protected stream (DRM)';
    case 'cors-blocked': return 'Video access blocked (CORS)';
    case 'error': return 'Guard unavailable';
    case 'unavailable': return 'SafeView unavailable on this page';
    case 'native-playback': return 'Native playback is unguarded';
    case 'loading': return 'Starting video guard…';
    case 'active':
    case 'paused':
      if (snapshot.damping) return snapshot.redDamping ? 'Damping red flash' : 'Damping luminance flash';
      if (snapshot.ready) return snapshot.status === 'paused' ? 'Video paused' : 'Watching & ready';
      return snapshot.status === 'paused' ? 'Waiting for playback' : 'Buffering protected video…';
    default: return 'Waiting for playback';
  }
}

function paintSettings(): void {
  enabled.checked = settings.enabled;
  enabled.disabled = false;
  element('power-label').textContent = settings.enabled ? 'On' : 'Off';
  sitePaused.disabled = !currentHost;
  sitePaused.checked = !!currentHost && settings.disabledHosts.includes(currentHost);
  element('site-label').textContent = currentHost === 'file://' ? 'Pause on local files' : currentHost ? `Pause on ${currentHost}` : 'Pause on this site';
  for (const radio of modes) radio.checked = radio.value === settings.mode;
  preset.value = settings.preset;
  lookahead.value = String(settings.lookaheadMs);
  lookaheadValue.value = `${settings.lookaheadMs} ms`;
  showBadge.checked = settings.showBadge;
}

function paintRisk(samples: number[]): void {
  const points = samples.map((risk, index) => {
    const x = 260 - (samples.length - 1 - index) * (260 / 32);
    return `${x.toFixed(1)},${(28 - Math.min(1, Math.max(0, risk)) * 24).toFixed(1)}`;
  });
  if (points.length === 1) points.unshift('252,28');
  element('risk-line').setAttribute('points', points.join(' '));
  const start = points[0]?.split(',')[0];
  element('risk-area').setAttribute('d', start === undefined ? '' : `M${start},28 L${points.join(' L')} L260,28 Z`);
  const latest = samples.at(-1);
  element('risk-chart').setAttribute('aria-label', latest === undefined ? 'No recent risk samples' : `Recent video risk, latest ${Math.round(latest * 100)} percent`);
}

function paint(snapshot: TabGuardSnapshot): void {
  currentHost = snapshot.host;
  if (!pendingUpdates && document.activeElement !== lookahead) paintSettings();
  const status = element('status');
  const statusText = formatStatus(snapshot);
  if (status.textContent !== statusText) status.textContent = statusText;
  element('status-card').dataset.state = snapshot.damping || ['cors-blocked', 'drm-blocked', 'error'].includes(snapshot.status)
    ? 'warning' : snapshot.ready ? 'ready' : 'quiet';
  const audio = {
    synced: `Audio synced · ${snapshot.lookaheadMs} ms`,
    suspended: 'Interact with the video to sync audio',
    bypassed: 'Audio delay bypassed',
    unavailable: 'Audio sync unavailable',
  };
  element('audio').textContent = audio[snapshot.audioStatus];
  element('damped').textContent = String(Math.trunc(snapshot.blockedCount));
  const detail = element('detail');
  let detailText = '';
  if (snapshot.host === 'file://' && snapshot.status === 'unavailable') {
    detailText = 'Allow file URL access for SafeView in your browser’s extension settings.';
  } else if (snapshot.host === 'file://' && snapshot.status === 'cors-blocked') {
    detailText = 'Your browser blocks frame access to this local video source.';
  } else if (snapshot.status === 'error') {
    detailText = snapshot.message ?? 'Protected video could not be rendered.';
  }
  detail.textContent = detailText;
  detail.hidden = !detail.textContent;
  paintRisk(snapshot.recentRisk);
}

async function refresh(): Promise<void> {
  if (readerBusy || pendingUpdates) return;
  const version = requestVersion;
  readerBusy = true;
  try {
    const tabId = currentTab?.id;
    const result: TabGuardSnapshot | MessageError = tabId === undefined
      ? createTabSnapshot(settings, null, 'unavailable')
      : await extension.runtime.sendMessage({ type: 'GET_TAB_STATUS', tabId, url: currentTab?.url } satisfies ExtensionMessage);
    if (version !== requestVersion) return;
    if ('error' in result) throw new Error(result.error);
    paint(result);
  } catch {
    if (version === requestVersion) paint(createTabSnapshot(settings, currentHost, 'unavailable'));
  } finally {
    readerBusy = false;
  }
}

async function save(update: SettingsUpdate): Promise<void> {
  ++requestVersion;
  ++pendingUpdates;
  notice.hidden = true;
  try {
    const result: Settings | MessageError = await extension.runtime.sendMessage({ type: 'UPDATE_SETTINGS', update } satisfies ExtensionMessage);
    if ('error' in result) throw new Error(result.error);
    settings = normalizeSettings(result);
  } catch {
    notice.textContent = 'SafeView could not save your settings.';
    notice.hidden = false;
  } finally {
    if (--pendingUpdates === 0) {
      paintSettings();
      void refresh();
    }
  }
}

enabled.addEventListener('change', () => { void save({ enabled: enabled.checked }); });
sitePaused.addEventListener('change', () => {
  if (currentHost) void save({ site: { host: currentHost, paused: sitePaused.checked } });
});
for (const mode of modes) mode.addEventListener('change', () => { if (isMode(mode.value)) void save({ mode: mode.value }); });
preset.addEventListener('change', () => { if (isPreset(preset.value)) void save({ preset: preset.value }); });
lookahead.addEventListener('input', () => { lookaheadValue.value = `${lookahead.value} ms`; });
lookahead.addEventListener('change', () => { void save({ lookaheadMs: lookahead.valueAsNumber }); });
showBadge.addEventListener('change', () => { void save({ showBadge: showBadge.checked }); });
element('settings').addEventListener('submit', (event) => event.preventDefault());

async function start(): Promise<void> {
  const [values, tabs] = await Promise.all([
    extension.storage.sync.get(SETTINGS_KEYS).catch(() => ({})),
    extension.tabs.query({ active: true, currentWindow: true }).catch(() => []),
  ]);
  settings = normalizeSettings(values);
  [currentTab] = tabs;
  paintSettings();
  void refresh();
  const timer = window.setInterval(() => { void refresh(); }, 360);
  window.addEventListener('pagehide', () => window.clearInterval(timer), { once: true });
  extension.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !isRecord(changes)) return;
    const updates = Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, value.newValue]));
    settings = normalizeSettings({ ...settings, ...updates });
    if (!pendingUpdates && document.activeElement !== lookahead) paintSettings();
  });
}

void start();
