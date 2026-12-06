const MIN_WIDTH = 160;
const MIN_HEIGHT = 90;

export interface VideoCandidate {
  video: HTMLVideoElement;
  playing: boolean;
  area: number;
}

export function compareVideoPriority(a: Omit<VideoCandidate, 'video'>, b: Omit<VideoCandidate, 'video'>): number {
  return Number(b.playing) - Number(a.playing) || b.area - a.area;
}

export function pickPrimaryVideo(videos: Iterable<HTMLVideoElement>, outsideView = new WeakSet<HTMLVideoElement>()): VideoCandidate | null {
  let primary: VideoCandidate | null = null;
  for (const video of videos) {
    if (!video.isConnected || outsideView.has(video)) continue;
    const fullscreen = document.fullscreenElement;
    if (fullscreen && fullscreen !== video && !fullscreen.contains(video)) continue;
    const playing = !video.paused && !video.ended;
    if (!playing && video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) continue;
    const rect = video.getBoundingClientRect();
    if (rect.width < MIN_WIDTH || rect.height < MIN_HEIGHT) continue;
    const width = Math.min(window.innerWidth, rect.right) - Math.max(0, rect.left);
    const height = Math.min(window.innerHeight, rect.bottom) - Math.max(0, rect.top);
    if (width <= 0 || height <= 0) continue;
    const { visibility, display } = getComputedStyle(video);
    if (visibility !== 'visible' || display === 'none') continue;
    const candidate = { video, playing, area: width * height };
    if (!primary || compareVideoPriority(candidate, primary) < 0) primary = candidate;
  }
  return primary;
}

const MEDIA_EVENTS = ['loadeddata', 'loadedmetadata', 'play', 'playing', 'pause', 'ended', 'emptied'];

export class VideoTracker {
  private readonly candidates = new Set<HTMLVideoElement>();
  private readonly outsideView = new WeakSet<HTMLVideoElement>();
  private readonly mutations = new MutationObserver((records) => this.onMutation(records));
  private readonly resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.schedule());
  private readonly intersection = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const video = entry.target as HTMLVideoElement;
      if (entry.isIntersecting) this.outsideView.delete(video);
      else this.outsideView.add(video);
    }
    this.schedule();
  });
  private frame: number | null = null;
  private previous: VideoCandidate | null = null;
  private url = location.href;
  private readonly urlTimer: number | undefined;

  constructor(private readonly onPrimary: (candidate: VideoCandidate | null) => void) {
    for (const video of document.querySelectorAll('video')) this.watch(video);
    this.mutations.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
    for (const event of MEDIA_EVENTS) document.addEventListener(event, this.onMedia, true);
    document.addEventListener('yt-navigate-finish', this.schedule);
    document.addEventListener('fullscreenchange', this.schedule);
    window.addEventListener('resize', this.schedule);
    window.addEventListener('popstate', this.schedule);
    if (location.hostname === 'www.twitch.tv') this.urlTimer = window.setInterval(this.checkUrl, 750);
    this.schedule();
  }

  get primary(): VideoCandidate | null {
    return this.previous;
  }

  dispose(): void {
    this.mutations.disconnect();
    this.resize?.disconnect();
    this.intersection?.disconnect();
    this.candidates.clear();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    if (this.urlTimer !== undefined) window.clearInterval(this.urlTimer);
    for (const event of MEDIA_EVENTS) document.removeEventListener(event, this.onMedia, true);
    document.removeEventListener('yt-navigate-finish', this.schedule);
    document.removeEventListener('fullscreenchange', this.schedule);
    window.removeEventListener('resize', this.schedule);
    window.removeEventListener('popstate', this.schedule);
  }

  private watch(video: HTMLVideoElement): void {
    if (this.candidates.has(video)) return;
    this.candidates.add(video);
    this.resize?.observe(video);
    this.intersection?.observe(video);
  }

  private onMutation(records: MutationRecord[]): void {
    let changed = false;
    for (const record of records) {
      if (record.type === 'attributes') {
        if ([...this.candidates].some((video) => record.target.contains(video))) changed = true;
        continue;
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node instanceof HTMLVideoElement) {
          this.watch(node);
          changed = true;
        }
        for (const video of node.querySelectorAll('video')) {
          this.watch(video);
          changed = true;
        }
      }
    }
    for (const video of this.candidates) {
      if (video.isConnected) continue;
      this.candidates.delete(video);
      this.outsideView.delete(video);
      this.resize?.unobserve(video);
      this.intersection?.unobserve(video);
      changed = true;
    }
    if (changed) this.schedule();
  }

  private readonly onMedia = (event: Event): void => {
    if (!(event.target instanceof HTMLVideoElement)) return;
    this.watch(event.target);
    this.schedule();
  };

  private readonly checkUrl = (): void => {
    if (location.href === this.url) return;
    this.url = location.href;
    this.schedule();
  };

  private readonly schedule = (): void => {
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      const candidate = pickPrimaryVideo(this.candidates, this.outsideView);
      const previous = this.previous;
      if (candidate?.video === previous?.video && candidate?.playing === previous?.playing && candidate?.area === previous?.area) return;
      this.previous = candidate;
      this.onPrimary(candidate);
    });
  };
}
