import { describe, expect, it } from 'vitest';
import { applySettingsUpdate, DEFAULT_SETTINGS, hostFromUrl, isEnabledOnHost, normalizeSettings } from '../src/settings';

describe('settings', () => {
  it('fills missing values and rejects invalid or unsafe values', () => {
    expect(normalizeSettings({ enabled: 'false', mode: 'passthrough', preset: 'strict', lookaheadMs: 900, showBadge: false })).toEqual({
      ...DEFAULT_SETTINGS, preset: 'strict', lookaheadMs: 600, showBadge: false,
    });
    expect(normalizeSettings({ lookaheadMs: NaN }).lookaheadMs).toBe(400);
    expect(normalizeSettings({ lookaheadMs: 120 }).lookaheadMs).toBe(250);
  });

  it('canonicalizes site variants, supports local files, and drops malformed entries', () => {
    expect(hostFromUrl('https://m.youtube.com/watch?v=test')).toBe('youtube.com');
    expect(hostFromUrl('https://player.vimeo.com/video/123')).toBe('vimeo.com');
    expect(hostFromUrl('file:///Users/example/video.html')).toBe('file://');
    expect(hostFromUrl('chrome://extensions')).toBeNull();
    expect(normalizeSettings({ disabledHosts: ['WWW.YouTube.com', 'm.youtube.com', 'file://', 'bad/host', '*'] }).disabledHosts)
      .toEqual(['youtube.com', 'file://']);
  });

  it('pauses and resumes the requested site without losing other preferences', () => {
    const initial = normalizeSettings({ preset: 'strict', disabledHosts: ['twitch.tv'] });
    const paused = applySettingsUpdate(initial, { site: { host: 'm.youtube.com', paused: true } });
    expect(isEnabledOnHost(paused, 'youtube.com')).toBe(false);
    expect(isEnabledOnHost(paused, 'vimeo.com')).toBe(true);
    const resumed = applySettingsUpdate(paused, { site: { host: 'youtube.com', paused: false }, enabled: false });
    expect(resumed).toEqual({ ...initial, enabled: false });
    expect(isEnabledOnHost(resumed, 'youtube.com')).toBe(false);
  });
});
