function button(action: () => void): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

const EVENTS = ['play', 'pause', 'ended', 'timeupdate', 'durationchange', 'volumechange', 'loadedmetadata'];

/** Native controls share the video's opacity, so local HTML players need controls on the replacement layer. */
export class NativeControls {
  readonly element = document.createElement('div');
  private readonly play = button(() => {
    if (this.video.paused) void this.video.play().catch(() => {});
    else this.video.pause();
  });
  private readonly seek = document.createElement('input');
  private scrubbing = false;
  private readonly mute = button(() => { this.video.muted = !this.video.muted; });
  private readonly volume = document.createElement('input');
  private readonly fullscreen = button(() => {
    const parent = this.video.parentElement;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else if (parent?.requestFullscreen) void parent.requestFullscreen().catch(() => {});
  });

  constructor(private readonly video: HTMLVideoElement) {
    this.element.className = 'native-controls';
    this.element.hidden = true;
    this.seek.type = 'range';
    this.seek.min = '0';
    this.seek.step = '0.1';
    this.seek.setAttribute('aria-label', 'Playback position');
    this.seek.addEventListener('input', () => { this.scrubbing = true; });
    this.seek.addEventListener('change', () => {
      this.scrubbing = false;
      this.video.currentTime = this.seek.valueAsNumber;
    });
    this.seek.addEventListener('pointercancel', () => {
      this.scrubbing = false;
      this.sync();
    });
    this.volume.type = 'range';
    this.volume.min = '0';
    this.volume.max = '1';
    this.volume.step = '0.05';
    this.volume.setAttribute('aria-label', 'Volume');
    this.volume.addEventListener('input', () => {
      this.video.volume = this.volume.valueAsNumber;
      this.video.muted = false;
    });
    this.element.append(this.play, this.seek, this.mute, this.volume, this.fullscreen);
    for (const event of EVENTS) this.video.addEventListener(event, this.sync);
    document.addEventListener('fullscreenchange', this.sync);
    this.sync();
  }

  dispose(): void {
    for (const event of EVENTS) this.video.removeEventListener(event, this.sync);
    document.removeEventListener('fullscreenchange', this.sync);
    this.element.remove();
  }

  private readonly sync = (): void => {
    this.play.textContent = this.video.paused ? 'Play' : 'Pause';
    this.mute.textContent = this.video.muted ? 'Unmute' : 'Mute';
    this.volume.valueAsNumber = this.video.muted ? 0 : this.video.volume;
    const duration = this.video.duration;
    this.seek.disabled = !Number.isFinite(duration) || duration <= 0;
    this.seek.max = this.seek.disabled ? '0' : String(duration);
    if (!this.scrubbing) this.seek.valueAsNumber = this.video.currentTime;
    this.fullscreen.hidden = !document.fullscreenEnabled;
    this.fullscreen.textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
  };
}
