// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { VideoOverlay } from '../src/overlay';

const overlays: VideoOverlay[] = [];
afterEach(() => {
  overlays.splice(0).forEach((overlay) => overlay.dispose());
  document.body.replaceChildren();
});

it.each(['disabled', 'cors-blocked', 'drm-blocked', 'error'] as const)('restores original video opacity immediately on %s', (status) => {
  const video = document.createElement('video');
  video.style.setProperty('opacity', '0.76', 'important');
  document.body.append(video);
  vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 360));
  const overlay = new VideoOverlay(video, document.createElement('canvas'), () => {});
  overlays.push(overlay);
  overlay.update('active', true, false, true);
  expect(video.style.opacity).toBe('0');
  overlay.update(status, false, false, true);
  expect(video.style.opacity).toBe('0.76');
  expect(video.style.getPropertyPriority('opacity')).toBe('important');
  expect(overlay.pill.hidden).toBe(status !== 'drm-blocked');
});

it('shields raw playback during warm-up and seek refill and restores it on disposal', () => {
  const video = document.createElement('video');
  const canvas = document.createElement('canvas');
  document.body.append(video);
  vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 360));
  const overlay = new VideoOverlay(video, canvas, () => {});
  overlays.push(overlay);
  // Warm-up / seek refill while playing: raw video stays covered until delayed frame renders.
  overlay.update('active', false, false, true, true);
  expect(video.style.opacity).toBe('0');
  expect(canvas.hidden).toBe(true);
  expect(overlay.pill.hidden).toBe(false);
  expect(overlay.pill.textContent).toBe('SafeView · Buffering lookahead…');
  // Delayed guarded frame rendered with damping.
  overlay.update('active', true, true, true, true);
  expect(video.style.opacity).toBe('0');
  expect(canvas.hidden).toBe(false);
  expect(overlay.pill.textContent).toBe('SafeView · Flash damped');
  // Seek clears rendered while keeping raw playback covered during refill.
  overlay.update('active', false, false, true, true);
  expect(video.style.opacity).toBe('0');
  expect(canvas.hidden).toBe(true);
  // Clean steady-state playback hides pill while keeping delayed canvas shown.
  overlay.update('active', true, false, true, true);
  expect(overlay.pill.hidden).toBe(true);
  expect(canvas.hidden).toBe(false);
  // Paused before playback (shieldWarmup = false) leaves static frame visible.
  overlay.update('paused', false, false, true, false);
  expect(video.style.opacity).toBe('');
  // Swapping the canvas (cold-startup shield → live guard canvas) keeps the shield intact.
  const replacement = document.createElement('canvas');
  overlay.update('idle', false, false, true, true);
  expect(video.style.opacity).toBe('0');
  overlay.setCanvas(replacement);
  expect(video.style.opacity).toBe('0');
  expect(replacement.hidden).toBe(true);
  overlay.update('active', true, false, true, true);
  expect(replacement.hidden).toBe(false);
  overlay.dispose();
  expect(video.style.opacity).toBe('');
  expect(overlay.host.isConnected).toBe(false);
});

it('re-applies pre-attach shielding immediately when exiting native fullscreen', () => {
  const video = document.createElement('video');
  document.body.append(video);
  vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 360));
  let fullscreenEl: Element | null = video;
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreenEl });
  try {
    let syncPreAttach = () => {};
    const overlay = new VideoOverlay(video, document.createElement('canvas'), () => syncPreAttach());
    overlays.push(overlay);
    syncPreAttach = () => overlay.update('idle', false, false, true, !overlay.nativePlayback);
    syncPreAttach();
    expect(video.style.opacity).toBe(''); // native fullscreen stays untouched
    fullscreenEl = null;
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(video.style.opacity).toBe('0'); // immediately shielded upon exiting fullscreen
  } finally {
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
  }
});
