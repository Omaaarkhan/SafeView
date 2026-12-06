import { VideoGuard, type GuardTelemetry } from '@safeview/web-engine';
import { extension } from './browser';
import {
  createContentMessageHandler, createTabSnapshot,
  type ExtensionMessage, type FrameStatus, type MessageError, type TabGuardSnapshot, type TabStatus,
} from './messages';
import { VideoOverlay } from './overlay';
import {
  DEFAULT_SETTINGS, SETTINGS_KEYS, hostFromUrl, isEnabledOnHost, normalizeSettings,
  type Settings, type SettingsUpdate,
} from './settings';
import { VideoTracker, type VideoCandidate } from './videoTracker';

const RISK_SAMPLES = 33;
const RISK_SAMPLE_MS = 180;
const DAMPING_THRESHOLD = 0.01;
const CUT_EVENTS = ['seeking', 'emptied', 'loadedmetadata'];
const PLAYBACK_EVENTS = ['play', 'playing', 'pause', 'ended'];

interface Attachment {
  guard: VideoGuard;
  video: HTMLVideoElement;
  overlay: VideoOverlay;
  telemetry: GuardTelemetry;
  rendered: boolean;
  animation: number | null;
  counted: number;
  needsAudioGesture: boolean;
  cut: () => void;
  playback: () => void;
  resume: () => void;
}

class ContentController {
  private readonly host = hostFromUrl(location.href);
  private settings: Settings = normalizeSettings(DEFAULT_SETTINGS);
  private settingsRevision = 0;
  private settingsLoaded = false;
  private tracker: VideoTracker | null = null;
  private candidate: VideoCandidate | null = null;
  private current: Attachment | null = null;
  private pending: HTMLVideoElement | null = null;
  private pendingOverlay: VideoOverlay | null = null;
  private clearPendingListeners: (() => void) | null = null;
  private failure: string | undefined;
  private generation = 0;
  private lastReport = '';
  private blockedCount = 0;
  private recentRisk: number[] = [];
  private lastRiskSample = -Infinity;

  start(): void {
    extension.runtime.onMessage.addListener(createContentMessageHandler(this.snapshot, this.updateSettings));
    extension.storage.onChanged.addListener((_changes, area) => {
      if (area === 'sync') void this.readSettings();
    });
    window.addEventListener('pagehide', this.suspend);
    window.addEventListener('pageshow', this.resume);
    this.resume();
    void this.readSettings();
  }

  private readonly resume = (): void => {
    if (this.tracker) return;
    this.lastReport = '';
    this.tracker = new VideoTracker((candidate) => {
      const changed = this.candidate?.video !== candidate?.video;
      this.candidate = candidate;
      if (changed) {
        this.detach();
        this.failure = undefined;
      }
      this.reconcile();
    });
    this.publish();
  };

  private readonly suspend = (): void => {
    this.tracker?.dispose();
    this.tracker = null;
    this.candidate = null;
    this.detach();
    this.lastReport = '';
    this.publish();
  };

  private async readSettings(): Promise<void> {
    const revision = ++this.settingsRevision;
    const values = await extension.storage.sync.get(SETTINGS_KEYS).catch(() => DEFAULT_SETTINGS);
    if (revision === this.settingsRevision) this.applySettings(normalizeSettings(values));
  }

  private readonly updateSettings = async (update: SettingsUpdate): Promise<TabGuardSnapshot> => {
    const response: Settings | MessageError = await extension.runtime.sendMessage({ type: 'UPDATE_SETTINGS', update } satisfies ExtensionMessage);
    if ('error' in response) throw new Error(response.error);
    ++this.settingsRevision;
    this.applySettings(normalizeSettings(response));
    return this.snapshot();
  };

  private applySettings(settings: Settings): void {
    const previous = this.settings;
    this.settings = settings;
    this.settingsLoaded = true;
    const attachment = this.current;
    if (attachment) {
      if (previous.mode !== settings.mode) attachment.guard.setMode(settings.mode);
      if (previous.preset !== settings.preset) attachment.guard.setPreset(settings.preset);
      if (previous.lookaheadMs !== settings.lookaheadMs) attachment.guard.setLookaheadMs(settings.lookaheadMs);
    }
    if (!isEnabledOnHost(previous, this.host) && isEnabledOnHost(settings, this.host)) this.failure = undefined;
    this.reconcile();
  }

  private reconcile(): void {
    const video = this.candidate?.video;
    const enabled = this.settingsLoaded && !!this.tracker && isEnabledOnHost(this.settings, this.host);
    if (this.current) this.syncPlayback(this.current, enabled);
    if (!enabled && this.pending) this.detach();
    if (video && enabled && !this.current && !this.pending && !this.failure) void this.attach(video);
    this.publish();
  }

  private async attach(video: HTMLVideoElement): Promise<void> {
    const generation = ++this.generation;
    this.pending = video;
    // Shield an already-playing video immediately before WASM fetch/init completes so cold
    // startup cannot expose unmitigated frames.
    const placeholder = document.createElement('canvas');
    let attachment: Attachment | undefined;
    let syncPreAttach = () => {};
    const overlay = new VideoOverlay(video, placeholder, () => {
      if (attachment && this.current === attachment) this.reconcile();
      else syncPreAttach();
    });
    this.pendingOverlay = overlay;
    const unverifiedDrm = !!(video as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys;
    syncPreAttach = () => {
      if (this.pendingOverlay !== overlay) return;
      const shouldShield = !video.paused && !unverifiedDrm && !overlay.nativePlayback;
      overlay.update('idle', false, false, this.settings.showBadge, shouldShield);
    };
    syncPreAttach();
    const clearPreAttachListeners = () => {
      for (const event of PLAYBACK_EVENTS) video.removeEventListener(event, syncPreAttach);
      if (this.clearPendingListeners === clearPreAttachListeners) this.clearPendingListeners = null;
    };
    this.clearPendingListeners = clearPreAttachListeners;
    for (const event of PLAYBACK_EVENTS) video.addEventListener(event, syncPreAttach);
    let guard: VideoGuard | undefined;
    try {
      guard = await VideoGuard.create(video, {
        coreOptions: { url: extension.runtime.getURL('safeview-core.wasm') },
        enabled: false,
        mode: this.settings.mode,
        preset: this.settings.preset,
        lookaheadMs: this.settings.lookaheadMs,
        autoRender: false,
        onTelemetry: (telemetry) => {
          if (attachment && this.current === attachment) this.onTelemetry(attachment, telemetry);
        },
      });
      clearPreAttachListeners();
      if (generation !== this.generation) {
        if (this.pendingOverlay === overlay) this.pendingOverlay = null;
        overlay.dispose();
        guard.dispose();
        return;
      }
      this.pending = null;
      this.pendingOverlay = null;
      overlay.setCanvas(guard.canvas as HTMLCanvasElement);
      attachment = {
        guard, video, overlay, telemetry: guard.getTelemetry(), rendered: false, animation: null,
        counted: 0, needsAudioGesture: false,
        cut: () => {
          if (!attachment) return;
          attachment.rendered = false;
          this.updatePresentation(attachment);
        },
        playback: () => {
          if (!attachment) return;
          this.updatePresentation(attachment);
        },
        resume: () => {
          if (!attachment?.needsAudioGesture || !attachment.guard.isEnabled) return;
          attachment.needsAudioGesture = false;
          this.removeGestureListeners(attachment);
          void guard?.resumeAudio();
        },
      };
      this.current = attachment;
      for (const event of CUT_EVENTS) video.addEventListener(event, attachment.cut);
      for (const event of PLAYBACK_EVENTS) video.addEventListener(event, attachment.playback);
      // Settings may have changed while fetching the local core.
      guard.setMode(this.settings.mode);
      guard.setPreset(this.settings.preset);
      guard.setLookaheadMs(this.settings.lookaheadMs);
      this.reconcile();
    } catch (error) {
      clearPreAttachListeners();
      if (this.pendingOverlay === overlay) this.pendingOverlay = null;
      if (generation !== this.generation) {
        overlay.dispose();
        return;
      }
      if (guard && this.current?.guard === guard) this.detach();
      else {
        overlay.dispose();
        guard?.dispose();
      }
      this.pending = null;
      this.failure = error instanceof Error ? error.message : String(error);
      this.publish();
    }
  }

  private syncPlayback(attachment: Attachment, enabled: boolean): void {
    attachment.guard.setEnabled(enabled && !attachment.overlay.nativePlayback);
    const { status } = attachment.telemetry;
    if (attachment.guard.isEnabled && (status === 'active' || status === 'paused' || status === 'idle')) {
      this.scheduleRender(attachment);
    } else {
      this.stopRender(attachment);
      attachment.rendered = false;
      if (!attachment.guard.isEnabled && attachment.needsAudioGesture) {
        attachment.needsAudioGesture = false;
        this.removeGestureListeners(attachment);
      }
    }
    this.updatePresentation(attachment);
  }

  private scheduleRender(attachment: Attachment): void {
    if (attachment.animation !== null) return;
    attachment.animation = requestAnimationFrame((now) => {
      attachment.animation = null;
      const drew = attachment.guard.renderTick(now);
      if (drew && !attachment.rendered) {
        attachment.rendered = true;
        this.updatePresentation(attachment);
      }
      const { status } = attachment.telemetry;
      if (attachment.guard.isEnabled && (status === 'active' || status === 'paused' || status === 'idle')) this.scheduleRender(attachment);
    });
  }

  private stopRender(attachment: Attachment): void {
    if (attachment.animation !== null) cancelAnimationFrame(attachment.animation);
    attachment.animation = null;
  }

  private onTelemetry(attachment: Attachment, telemetry: GuardTelemetry): void {
    const oldMetrics = attachment.telemetry.metrics;
    attachment.telemetry = telemetry;
    const { status, metrics } = telemetry;
    if (status === 'active' || status === 'paused' || status === 'idle') this.scheduleRender(attachment);
    else {
      this.stopRender(attachment);
      attachment.rendered = false;
    }
    if (telemetry.renderer === 'none' || attachment.guard.renderer.isContextLost) attachment.rendered = false;
    if (telemetry.audio === 'suspended' && attachment.guard.isEnabled && !attachment.needsAudioGesture) {
      attachment.needsAudioGesture = true;
      document.addEventListener('pointerdown', attachment.resume, true);
      document.addEventListener('keydown', attachment.resume, true);
    } else if (telemetry.audio !== 'suspended') {
      attachment.needsAudioGesture = false;
      this.removeGestureListeners(attachment);
    }
    if (metrics && metrics !== oldMetrics) {
      this.blockedCount += Math.max(0, metrics.totalHazardsMitigated - attachment.counted);
      attachment.counted = metrics.totalHazardsMitigated;
      if (telemetry.timestampMs - this.lastRiskSample >= RISK_SAMPLE_MS) {
        this.recentRisk.push(Math.min(1, Math.max(0, metrics.riskScore)));
        if (this.recentRisk.length > RISK_SAMPLES) this.recentRisk.shift();
        this.lastRiskSample = telemetry.timestampMs;
      }
    }
    this.updatePresentation(attachment);
  }

  private removeGestureListeners(attachment: Attachment): void {
    document.removeEventListener('pointerdown', attachment.resume, true);
    document.removeEventListener('keydown', attachment.resume, true);
  }

  private updatePresentation(attachment: Attachment): void {
    const { status, dampingStrength, redDesatStrength } = attachment.telemetry;
    const unverifiedDrm =
      !!(attachment.video as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys && status === 'idle';
    const shieldWarmup =
      attachment.guard.isEnabled &&
      !attachment.video.paused &&
      !unverifiedDrm &&
      (status === 'idle' || status === 'active');
    attachment.overlay.update(
      status,
      attachment.rendered,
      Math.max(dampingStrength, redDesatStrength) >= DAMPING_THRESHOLD,
      this.settings.showBadge,
      shieldWarmup,
    );
    this.publish();
  }

  private detach(): void {
    ++this.generation;
    this.pending = null;
    this.clearPendingListeners?.();
    this.clearPendingListeners = null;
    this.pendingOverlay?.dispose();
    this.pendingOverlay = null;
    const attachment = this.current;
    this.current = null;
    if (!attachment) return;
    this.stopRender(attachment);
    this.removeGestureListeners(attachment);
    for (const event of CUT_EVENTS) attachment.video.removeEventListener(event, attachment.cut);
    for (const event of PLAYBACK_EVENTS) attachment.video.removeEventListener(event, attachment.playback);
    attachment.overlay.dispose();
    attachment.guard.dispose();
  }

  private status(): TabStatus {
    if (!this.settingsLoaded) return 'loading';
    if (!isEnabledOnHost(this.settings, this.host)) return 'disabled';
    if (!this.candidate) return 'no-video';
    if (this.failure) return 'error';
    if (this.current?.overlay.nativePlayback) return 'native-playback';
    if (this.current?.telemetry.renderer === 'none' || this.current?.guard.renderer.isContextLost) return 'error';
    return this.current?.telemetry.status ?? 'loading';
  }

  private readonly snapshot = (): TabGuardSnapshot => {
    const status = this.status();
    const snapshot = createTabSnapshot(this.settings, this.host, status);
    const telemetry = this.current?.telemetry;
    const ready = !!this.current?.rendered && (status === 'active' || status === 'paused');
    const redDamping = ready && (telemetry?.redDesatStrength ?? 0) >= DAMPING_THRESHOLD;
    return {
      ...snapshot, ready, redDamping,
      damping: redDamping || (ready && (telemetry?.dampingStrength ?? 0) >= DAMPING_THRESHOLD),
      audioStatus: telemetry?.audio ?? 'unavailable',
      metrics: status === 'active' || status === 'paused' ? telemetry?.metrics ?? null : null,
      hazardLevel: ready ? telemetry?.hazardLevel ?? 0 : 0,
      hazardKind: ready ? telemetry?.hazardKind ?? 0 : 0,
      blockedCount: this.blockedCount,
      recentRisk: [...this.recentRisk],
      message: this.failure ?? telemetry?.message,
    };
  };

  private publish(): void {
    let state: FrameStatus | null = null;
    if (this.candidate) {
      const status = this.status();
      const attachment = this.current;
      const ready = !!attachment?.rendered && (status === 'active' || status === 'paused');
      const damping = ready && Math.max(attachment?.telemetry.dampingStrength ?? 0, attachment?.telemetry.redDesatStrength ?? 0) >= DAMPING_THRESHOLD;
      state = { status, ready, damping, playing: this.candidate.playing, area: Math.round(this.candidate.area) };
    }
    const report = JSON.stringify(state);
    if (report === this.lastReport) return;
    this.lastReport = report;
    void extension.runtime.sendMessage({ type: 'TAB_STATUS', state } satisfies ExtensionMessage).catch(() => {
      if (this.lastReport === report) this.lastReport = '';
    });
  }
}

new ContentController().start();
