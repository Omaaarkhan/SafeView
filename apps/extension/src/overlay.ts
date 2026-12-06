import type { GuardStatus } from '@safeview/web-engine';
import { NativeControls } from './nativeControls';

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function objectOffset(value: string, available: number): number {
  if (value === 'left' || value === 'top') return 0;
  if (value === 'right' || value === 'bottom') return available;
  if (value.endsWith('%')) return available * parseFloat(value) / 100;
  if (value.endsWith('px')) return parseFloat(value);
  return available / 2;
}

export function displayedVideoRect(box: Rect, naturalWidth: number, naturalHeight: number, fit: string, position = '50% 50%'): Rect {
  if (!naturalWidth || !naturalHeight || !['contain', 'scale-down', 'none'].includes(fit)) return box;
  let scale = Math.min(box.width / naturalWidth, box.height / naturalHeight);
  if (fit === 'scale-down') scale = Math.min(scale, 1);
  if (fit === 'none') scale = 1;
  const width = naturalWidth * scale;
  const height = naturalHeight * scale;
  const [x, y = '50%'] = position.split(' ');
  const left = Math.max(0, objectOffset(x, box.width - width));
  const top = Math.max(0, objectOffset(y, box.height - height));
  return { left: box.left + left, top: box.top + top, width: Math.min(width, box.width - left), height: Math.min(height, box.height - top) };
}

const STYLES = `
  [hidden] { display: none !important; }
  .picture, canvas, .pill, .native-controls { position: absolute; box-sizing: border-box; }
  canvas { inset: 0; width: 100%; height: 100%; pointer-events: none; }
  .picture { overflow: hidden; pointer-events: none; }
  .picture[data-covered] { background: #000; }
  .pill { max-width: calc(100% - 16px); overflow: hidden; padding: 5px 9px; border-radius: 20px;
    border: 1px solid #82e4d64f; background: #102225ed; color: #c2fff5; white-space: nowrap;
    text-overflow: ellipsis; pointer-events: none; font: 600 11px/1.4 system-ui, sans-serif; }
  .pill[data-drm] { background: #242a34ed; color: #edf0f6; border-color: #d4dfed54; }
  .native-controls { inset: auto 0 0; display: flex; align-items: center; gap: 7px; padding: 6px;
    background: #131e26ed; color: white; pointer-events: auto; font: 600 11px system-ui, sans-serif; }
  .native-controls button { border: 1px solid #537178; border-radius: 4px; padding: 3px 5px;
    background: #1e353c; color: white; cursor: pointer; font: inherit; white-space: nowrap; }
  .native-controls input { accent-color: #53d5c1; min-width: 0; margin: 0; width: 35px; }
  .native-controls input:first-of-type { flex: 1; }
`;

const LAYOUT_EVENTS = ['loadedmetadata', 'resize', 'enterpictureinpicture', 'leavepictureinpicture'];

export class VideoOverlay {
  readonly host = document.createElement('safeview-player-layer');
  readonly pill = document.createElement('div');
  private readonly picture = document.createElement('div');
  private readonly controls: NativeControls;
  private readonly resize: ResizeObserver | undefined;
  private frame: number | null = null;
  private originalOpacity: { value: string; priority: string } | null = null;
  private status: GuardStatus = 'idle';
  private rendered = false;
  private damping = false;
  private showBadge = true;
  private shieldWarmup = false;
  private canCover = false;
  private disposed = false;

  constructor(
    private readonly video: HTMLVideoElement,
    private canvas: HTMLCanvasElement,
    private readonly onPresentationChange: () => void,
  ) {
    this.host.style.setProperty('all', 'initial', 'important');
    this.host.style.setProperty('position', 'fixed', 'important');
    this.host.style.setProperty('inset', '0', 'important');
    this.host.style.setProperty('pointer-events', 'none', 'important');
    this.host.setAttribute('aria-label', 'SafeView video layer');
    const shadow = this.host.attachShadow({ mode: 'open' });
    if (typeof CSSStyleSheet.prototype.replaceSync === 'function') {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(STYLES);
      shadow.adoptedStyleSheets = [sheet];
    } else {
      const style = document.createElement('style');
      style.textContent = STYLES;
      shadow.append(style);
    }
    this.controls = new NativeControls(video);
    this.picture.className = 'picture';
    this.pill.className = 'pill';
    this.pill.setAttribute('aria-hidden', 'true');
    this.pill.hidden = true;
    this.canvas.setAttribute('aria-hidden', 'true');
    this.canvas.hidden = true;
    this.picture.append(canvas, this.controls.element);
    shadow.append(this.picture, this.pill);
    if (typeof ResizeObserver !== 'undefined') {
      this.resize = new ResizeObserver(this.schedule);
      this.resize.observe(video);
    }
    window.addEventListener('scroll', this.schedule, { capture: true, passive: true });
    window.addEventListener('resize', this.schedule);
    document.addEventListener('fullscreenchange', this.layout);
    for (const event of LAYOUT_EVENTS) video.addEventListener(event, this.layout);
    this.layout();
  }

  get nativePlayback(): boolean {
    return document.fullscreenElement === this.video || document.pictureInPictureElement === this.video;
  }

  /** Replaces the rendered canvas (e.g. after async VideoGuard creation completes). */
  setCanvas(canvas: HTMLCanvasElement): void {
    if (this.disposed || canvas === this.canvas) return;
    canvas.setAttribute('aria-hidden', 'true');
    canvas.hidden = this.canvas.hidden;
    this.canvas.replaceWith(canvas);
    this.canvas = canvas;
    this.layout();
  }

  update(status: GuardStatus, rendered: boolean, damping: boolean, showBadge: boolean, shieldWarmup = false): void {
    this.status = status;
    this.rendered = rendered;
    this.damping = damping;
    this.showBadge = showBadge;
    this.shieldWarmup = shieldWarmup;
    this.paint();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.restoreVideo();
    this.resize?.disconnect();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    window.removeEventListener('scroll', this.schedule, true);
    window.removeEventListener('resize', this.schedule);
    document.removeEventListener('fullscreenchange', this.layout);
    for (const event of LAYOUT_EVENTS) this.video.removeEventListener(event, this.layout);
    this.controls.dispose();
    this.host.remove();
  }

  private readonly schedule = (): void => {
    if (this.frame === null) this.frame = requestAnimationFrame(this.layout);
  };

  private readonly layout = (): void => {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    const fullscreen = document.fullscreenElement;
    const parent = this.video.parentElement;
    const rect = this.video.getBoundingClientRect();
    this.canCover = !!parent && this.video.isConnected && rect.width > 0 && rect.height > 0 &&
      !this.nativePlayback && (!fullscreen || fullscreen.contains(this.video));
    if (this.canCover) {
      if (this.host.parentElement !== parent || this.video.nextElementSibling !== this.host) this.video.after(this.host);
      const css = getComputedStyle(this.video);
      this.host.style.setProperty('z-index', css.zIndex || 'auto', 'important');
      const origin = this.host.getBoundingClientRect();
      const sx = origin.width / this.host.clientWidth || 1;
      const sy = origin.height / this.host.clientHeight || 1;
      const number = (value: string) => parseFloat(value) || 0;
      const left = number(css.borderLeftWidth) + number(css.paddingLeft);
      const right = number(css.borderRightWidth) + number(css.paddingRight);
      const top = number(css.borderTopWidth) + number(css.paddingTop);
      const bottom = number(css.borderBottomWidth) + number(css.paddingBottom);
      const box = {
        left: (rect.left - origin.left) / sx + left,
        top: (rect.top - origin.top) / sy + top,
        width: Math.max(0, rect.width / sx - left - right),
        height: Math.max(0, rect.height / sy - top - bottom),
      };
      this.canCover = box.width > 0 && box.height > 0;
      const fit = css.objectFit || 'fill';
      const position = css.objectPosition || '50% 50%';
      const actual = displayedVideoRect(box, this.video.videoWidth, this.video.videoHeight, fit, position);
      Object.assign(this.picture.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
      Object.assign(this.canvas.style, { objectFit: fit, objectPosition: position });
      Object.assign(this.pill.style, { left: `${actual.left + 8}px`, top: `${actual.top + 8}px`, maxWidth: `${Math.max(0, actual.width - 16)}px` });
    }
    this.paint();
    this.onPresentationChange();
  };

  private paint(): void {
    const supported = this.status === 'active' || this.status === 'paused' || this.status === 'idle';
    const covered = this.canCover && supported && (this.rendered || this.shieldWarmup);
    this.canvas.hidden = !(covered && this.rendered);
    this.picture.toggleAttribute('data-covered', covered);
    this.controls.element.hidden = !covered || !this.video.controls;
    const hasOurOpacity = this.video.style.opacity === '0' && this.video.style.getPropertyPriority('opacity') === 'important';
    if (covered && (!this.originalOpacity || !hasOurOpacity)) {
      this.originalOpacity = { value: this.video.style.opacity, priority: this.video.style.getPropertyPriority('opacity') };
      this.video.style.setProperty('opacity', '0', 'important');
    } else if (!covered) {
      this.restoreVideo();
    }
    const drm = this.status === 'drm-blocked';
    const buffering = covered && !this.rendered && this.status !== 'paused';
    this.pill.hidden = !this.canCover || !this.showBadge || !(drm || buffering || (covered && this.rendered && this.damping));
    this.pill.toggleAttribute('data-drm', drm);
    if (!this.pill.hidden) {
      this.pill.textContent = drm
        ? 'SafeView · Protected stream (DRM)'
        : buffering
          ? 'SafeView · Buffering lookahead…'
          : 'SafeView · Flash damped';
    }
  }

  private restoreVideo(): void {
    if (!this.originalOpacity) return;
    if (this.video.style.opacity === '0' && this.video.style.getPropertyPriority('opacity') === 'important') {
      this.video.style.setProperty('opacity', this.originalOpacity.value, this.originalOpacity.priority);
    }
    this.originalOpacity = null;
  }
}
