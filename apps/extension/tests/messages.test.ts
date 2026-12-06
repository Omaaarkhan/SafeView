import { describe, expect, it, vi } from 'vitest';
import { createContentMessageHandler, createTabSnapshot, getActionBadge, isSettingsUpdate } from '../src/messages';
import { DEFAULT_SETTINGS } from '../src/settings';

const snapshot = createTabSnapshot(DEFAULT_SETTINGS, 'youtube.com', 'no-video');

describe('popup and content protocol', () => {
  it('returns a live snapshot synchronously and ignores unrelated messages', () => {
    const send = vi.fn();
    const handler = createContentMessageHandler(() => snapshot, vi.fn());
    expect(handler({ type: 'GET_STATUS' }, {}, send)).toBeUndefined();
    expect(send).toHaveBeenCalledWith(snapshot);
    send.mockClear();
    expect(handler({ type: 'TAB_STATUS' }, {}, send)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the channel open for a valid update and replies after applying settings', async () => {
    const update = { site: { host: 'youtube.com', paused: true } };
    const paused = { ...snapshot, status: 'disabled' as const, sitePaused: true };
    const apply = vi.fn().mockResolvedValue(paused);
    const send = vi.fn();
    const handler = createContentMessageHandler(() => snapshot, apply);
    expect(handler({ type: 'UPDATE_SETTINGS', update }, {}, send)).toBe(true);
    expect(apply).toHaveBeenCalledWith(update);
    await Promise.resolve();
    expect(send).toHaveBeenCalledWith(paused);
  });

  it('rejects invalid update payloads and maps badge to the displayed guard state', () => {
    expect(isSettingsUpdate({ enabled: 'yes' })).toBe(false);
    expect(isSettingsUpdate({ mode: 'passthrough' })).toBe(false);
    expect(isSettingsUpdate({ site: { host: '*', paused: true } })).toBe(false);
    expect(getActionBadge({ status: 'active', damping: false, ready: true })).toMatchObject({ text: 'ON' });
    expect(getActionBadge({ status: 'active', damping: true, ready: true })).toMatchObject({ text: '!' });
    expect(getActionBadge({ status: 'drm-blocked', damping: false, ready: false })).toMatchObject({ text: 'DRM' });
    expect(getActionBadge({ status: 'cors-blocked', damping: false, ready: false }).text).toBe('');
  });
});
