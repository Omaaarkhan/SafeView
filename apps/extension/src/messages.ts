import type { AudioSyncStatus, FrameMetrics, GuardStatus, HazardLevel } from '@safeview/web-engine';
import {
  isMode, isPreset, normalizeHost, type Settings, type SettingsUpdate,
} from './settings';

export type TabStatus = GuardStatus | 'no-video' | 'loading' | 'unavailable' | 'native-playback';

export interface GuardState {
  status: TabStatus;
  ready: boolean;
  damping: boolean;
}

export interface TabGuardSnapshot extends GuardState {
  host: string | null;
  enabled: boolean;
  sitePaused: boolean;
  showBadge: boolean;
  audioStatus: AudioSyncStatus;
  mode: Settings['mode'];
  preset: Settings['preset'];
  lookaheadMs: number;
  metrics: FrameMetrics | null;
  hazardLevel: HazardLevel;
  hazardKind: number;
  redDamping: boolean;
  blockedCount: number;
  recentRisk: number[];
  message?: string;
}

export interface FrameStatus extends GuardState {
  playing: boolean;
  area: number;
}

export type ExtensionMessage =
  | { type: 'GET_STATUS' }
  | { type: 'GET_TAB_STATUS'; tabId: number; url?: string }
  | { type: 'UPDATE_SETTINGS'; update: SettingsUpdate }
  | { type: 'TAB_STATUS'; state: FrameStatus | null };

export interface MessageError {
  error: string;
}

export function createTabSnapshot(settings: Settings, host: string | null, status: TabStatus): TabGuardSnapshot {
  return {
    status, host, enabled: settings.enabled, sitePaused: !!host && settings.disabledHosts.includes(host),
    showBadge: settings.showBadge, audioStatus: 'unavailable', mode: settings.mode,
    preset: settings.preset, lookaheadMs: settings.lookaheadMs, metrics: null, hazardLevel: 0,
    hazardKind: 0, ready: false, damping: false, redDamping: false, blockedCount: 0, recentRisk: [],
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isSettingsUpdate(value: unknown): value is SettingsUpdate {
  if (!isRecord(value) || Object.keys(value).length === 0) return false;
  return Object.entries(value).every(([key, field]) => {
    switch (key) {
      case 'enabled':
      case 'showBadge': return typeof field === 'boolean';
      case 'mode': return isMode(field);
      case 'preset': return isPreset(field);
      case 'lookaheadMs': return typeof field === 'number' && Number.isFinite(field);
      case 'site': return isRecord(field) && typeof field.host === 'string' && !!normalizeHost(field.host) && typeof field.paused === 'boolean';
      default: return false;
    }
  });
}

export function errorMessage(error: unknown): MessageError {
  return { error: error instanceof Error ? error.message : String(error) };
}

export function createContentMessageHandler(
  snapshot: () => TabGuardSnapshot,
  update: (changes: SettingsUpdate) => Promise<TabGuardSnapshot>,
) {
  return (message: unknown, _sender: chrome.runtime.MessageSender, reply: (value: unknown) => void): true | undefined => {
    if (!isRecord(message)) return;
    if (message.type === 'GET_STATUS') reply(snapshot());
    if (message.type === 'UPDATE_SETTINGS' && isSettingsUpdate(message.update)) {
      void update(message.update).then(reply, (error) => reply(errorMessage(error)));
      return true;
    }
  };
}

export function getActionBadge(state: GuardState | null): { text: string; color: string } {
  if (state?.status === 'drm-blocked') return { text: 'DRM', color: '#5c6678' };
  if (state?.damping) return { text: '!', color: '#9b4b0e' };
  if (state?.ready) return { text: 'ON', color: '#08796e' };
  return { text: '', color: '#5c6678' };
}
