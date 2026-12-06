import { DEFAULT_LOOKAHEAD_MS, type MitigationMode, type Preset } from '@safeview/web-engine';

export type GuardMode = Exclude<MitigationMode, 'passthrough'>;

export interface Settings {
  enabled: boolean;
  disabledHosts: string[];
  mode: GuardMode;
  preset: Preset;
  lookaheadMs: number;
  showBadge: boolean;
}

export type SettingsUpdate = Partial<Omit<Settings, 'disabledHosts'>> & {
  site?: { host: string; paused: boolean };
};

export const MIN_LOOKAHEAD = 250;
export const MAX_LOOKAHEAD = 600;

export const DEFAULT_SETTINGS: Readonly<Settings> = {
  enabled: true,
  disabledHosts: [],
  mode: 'smart-damp',
  preset: 'standard',
  lookaheadMs: DEFAULT_LOOKAHEAD_MS,
  showBadge: true,
};

export const SETTINGS_KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[];

export function normalizeHost(value: string): string | null {
  const host = value.trim().toLowerCase().replace(/\.$/, '');
  if (host === 'file://') return host;
  if (!/^[a-z0-9]+(?:[.\-][a-z0-9]+)*$/.test(host) || !host.includes('.')) return null;
  if (host === 'm.youtube.com') return 'youtube.com';
  if (host === 'player.vimeo.com') return 'vimeo.com';
  return host.replace(/^www\./, '');
}

export function hostFromUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'file:') return 'file://';
    if (url.protocol === 'https:' || url.protocol === 'http:') return normalizeHost(url.hostname);
  } catch {
    // The active tab may be a browser-internal page or still opening.
  }
  return null;
}

export function isSupportedUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    if (url.protocol === 'file:') return true;
    if (url.protocol !== 'https:') return false;
    if (url.hostname === 'player.vimeo.com') return url.pathname.startsWith('/video/');
    return ['www.youtube.com', 'm.youtube.com', 'www.twitch.tv', 'vimeo.com'].includes(url.hostname);
  } catch {
    return false;
  }
}

export function isMode(value: unknown): value is GuardMode {
  return value === 'smart-damp' || value === 'soft-dim' || value === 'blackout';
}

export function isPreset(value: unknown): value is Preset {
  return value === 'standard' || value === 'strict';
}

export function normalizeSettings(values: Partial<Record<keyof Settings, unknown>> = {}): Settings {
  const disabledHosts = new Set<string>();
  if (Array.isArray(values.disabledHosts)) {
    for (const value of values.disabledHosts) {
      const host = typeof value === 'string' ? normalizeHost(value) : null;
      if (host) disabledHosts.add(host);
    }
  }
  const lookahead = typeof values.lookaheadMs === 'number' && Number.isFinite(values.lookaheadMs)
    ? Math.round(Math.min(MAX_LOOKAHEAD, Math.max(MIN_LOOKAHEAD, values.lookaheadMs)))
    : DEFAULT_SETTINGS.lookaheadMs;
  return {
    enabled: typeof values.enabled === 'boolean' ? values.enabled : DEFAULT_SETTINGS.enabled,
    disabledHosts: [...disabledHosts],
    mode: isMode(values.mode) ? values.mode : DEFAULT_SETTINGS.mode,
    preset: isPreset(values.preset) ? values.preset : DEFAULT_SETTINGS.preset,
    lookaheadMs: lookahead,
    showBadge: typeof values.showBadge === 'boolean' ? values.showBadge : DEFAULT_SETTINGS.showBadge,
  };
}

export function applySettingsUpdate(settings: Settings, { site, ...changes }: SettingsUpdate): Settings {
  const disabledHosts = new Set(settings.disabledHosts);
  const host = site && normalizeHost(site.host);
  if (host) {
    if (site.paused) disabledHosts.add(host);
    else disabledHosts.delete(host);
  }
  return normalizeSettings({ ...settings, ...changes, disabledHosts: [...disabledHosts] });
}

export function isEnabledOnHost(settings: Settings, host: string | null): boolean {
  return settings.enabled && (host === null || !settings.disabledHosts.includes(host));
}
