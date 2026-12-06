// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pickPrimaryVideo } from '../src/videoTracker';
import { displayedVideoRect } from '../src/overlay';

function video(width: number, height: number, paused = false, left = 0, readyState = 4): HTMLVideoElement {
  const element = document.createElement('video');
  Object.defineProperties(element, { paused: { value: paused }, readyState: { value: readyState } });
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, 0, width, height));
  document.body.append(element);
  return element;
}

afterEach(() => document.body.replaceChildren());

describe('primary video', () => {
  it('prefers the largest playing video and ignores hidden, tiny and offscreen previews', () => {
    const hidden = video(900, 500);
    hidden.style.visibility = 'hidden';
    const offscreen = video(900, 500, false, 3000);
    const tiny = video(159, 90);
    const paused = video(800, 450, true);
    const primary = video(560, 315);
    const smaller = video(320, 180);
    expect(pickPrimaryVideo([hidden, offscreen, tiny, paused, primary, smaller])?.video).toBe(primary);
  });

  it('falls back to a ready paused video and skips an empty player', () => {
    const empty = video(800, 450, true, 0, 0);
    const paused = video(640, 360, true);
    expect(pickPrimaryVideo([empty, paused])?.video).toBe(paused);
  });
});

describe('displayed video rect', () => {
  it('centers a 16:9 picture within a taller contain player', () => {
    expect(displayedVideoRect({ left: 20, top: 50, width: 800, height: 600 }, 1920, 1080, 'contain')).toEqual({
      left: 20, top: 125, width: 800, height: 450,
    });
  });

  it('handles pillarboxing and leaves fill, cover and unknown natural size at the player bounds', () => {
    const box = { left: 0, top: 0, width: 900, height: 400 };
    expect(displayedVideoRect(box, 400, 400, 'contain')).toEqual({ left: 250, top: 0, width: 400, height: 400 });
    expect(displayedVideoRect(box, 400, 400, 'contain', '100% 0%').left).toBe(500);
    expect(displayedVideoRect(box, 400, 400, 'cover')).toEqual(box);
    expect(displayedVideoRect(box, 400, 400, 'fill')).toEqual(box);
    expect(displayedVideoRect(box, 0, 0, 'contain')).toEqual(box);
  });
});
