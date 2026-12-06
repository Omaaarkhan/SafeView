import {
  Columns2,
  Eye,
  EyeOff,
  Grid3x3,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  SquareSplitHorizontal,
  TriangleAlert,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { SYNTHETIC_SCENARIOS, type MitigationMode, type Preset } from '@safeview/web-engine';
import { Chip, Control, Segmented, Switch } from '../components/Segmented';
import { createCore } from '../lib/core';
import {
  LOOKAHEAD_MAX,
  LOOKAHEAD_MIN,
  LOOKAHEAD_STEP,
  MODE_LABELS,
  MODE_ORDER,
  PRESET_LABELS,
  formatRate,
  formatReadout,
  levelLabel,
  levelTone,
} from '../lib/format';
import { DEFAULT_LIVE_SETTINGS, LiveEngine, type LiveSettings, type LiveSnapshot, type PlaybackSpeed } from '../lib/liveEngine';
import { STUDIO_SCENARIOS, expectedHazard, studioScenario } from '../lib/scenarios';
import { TelemetryStrip } from './TelemetryStrip';

type ViewMode = 'side' | 'wipe';
type EngineState = 'loading' | 'ready' | 'error';
type FlashWarning = { kind: 'demo' } | { kind: 'reveal' } | null;

const SNAPSHOT_MS = 100;

interface LiveGuardProps {
  /** Pauses the render loop while the tab is hidden (state is kept). */
  active: boolean;
}

export function LiveGuard({ active }: LiveGuardProps) {
  const rawCanvasRef = useRef<HTMLCanvasElement>(null);
  const outCanvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<LiveEngine | null>(null);
  const modalPrimaryRef = useRef<HTMLButtonElement>(null);

  // Always start paused so flashing scenarios never autoplay without explicit consent.
  const [settings, setSettings] = useState<LiveSettings>(() => ({
    ...DEFAULT_LIVE_SETTINGS,
    playing: false,
  }));
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const [engineState, setEngineState] = useState<EngineState>('loading');
  const [forceCanvas2D, setForceCanvas2D] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(null);
  const [view, setView] = useState<ViewMode>('side');
  const [wipe, setWipe] = useState(0.5);
  const [revealed, setRevealed] = useState(false);
  const [acknowledgedDemo, setAcknowledgedDemo] = useState(false);
  const [acknowledgedRaw, setAcknowledgedRaw] = useState(false);
  const [warning, setWarning] = useState<FlashWarning>(null);
  const [tuningOpen, setTuningOpen] = useState(false);
  const [audioOn, setAudioOn] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);

  // Engine lifecycle: two independent WASM cores (guard + closed-loop proof).
  useEffect(() => {
    let cancelled = false;
    let engine: LiveEngine | null = null;
    (async () => {
      try {
        const preset = settingsRef.current.preset;
        const [guardCore, proofCore] = await Promise.all([createCore(preset), createCore(preset)]);
        if (cancelled || !rawCanvasRef.current || !outCanvasRef.current) return;
        engine = new LiveEngine({
          rawCanvas: rawCanvasRef.current,
          outputCanvas: outCanvasRef.current,
          guardCore,
          proofCore,
          settings: settingsRef.current,
          preferWebGL: !forceCanvas2D,
        });
        if (engine.guard.renderer.backend === 'none') {
          engine.dispose();
          engine = null;
          if (!forceCanvas2D) {
            // Canvas is locked to WebGL2 after a failed shader init; remount a fresh canvas for 2D.
            setForceCanvas2D(true);
            return;
          }
          throw new Error('Output renderer unavailable (WebGL2 and 2D context creation failed)');
        }
        engineRef.current = engine;
        setEngineState('ready');
        setSnapshot(engine.snapshot());
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setEngineState('error');
      }
    })();
    return () => {
      cancelled = true;
      engine?.dispose();
      engineRef.current = null;
    };
  }, [forceCanvas2D]);

  // Loop runs only while the workspace is visible.
  useEffect(() => {
    if (!active) setWarning(null);
    const engine = engineRef.current;
    if (!engine || engineState !== 'ready') return;
    if (active) engine.start();
    else engine.stop();
    return () => engine.stop();
  }, [active, engineState]);

  // ~10 Hz UI snapshots: React never re-renders per video frame.
  useEffect(() => {
    if (engineState !== 'ready' || !active) return;
    const id = window.setInterval(() => {
      const engine = engineRef.current;
      if (engine) setSnapshot(engine.snapshot());
    }, SNAPSHOT_MS);
    return () => window.clearInterval(id);
  }, [engineState, active]);

  // Focus & Escape handling for the flashing-lights warning modal.
  useEffect(() => {
    if (!warning) return;
    modalPrimaryRef.current?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setWarning(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [warning]);

  const update = useCallback((partial: Partial<LiveSettings>) => {
    setSettings((prev) => ({ ...prev, ...partial }));
    engineRef.current?.update(partial);
    const engine = engineRef.current;
    if (engine) setSnapshot(engine.snapshot());
  }, []);

  const requestPlayToggle = useCallback(() => {
    if (settingsRef.current.playing) {
      update({ playing: false });
      return;
    }
    if (!acknowledgedDemo) {
      setWarning({ kind: 'demo' });
      return;
    }
    update({ playing: true });
  }, [acknowledgedDemo, update]);

  const requestRevealToggle = useCallback(() => {
    if (revealed) {
      setRevealed(false);
      return;
    }
    if (!acknowledgedRaw) {
      setWarning({ kind: 'reveal' });
      return;
    }
    setRevealed(true);
  }, [revealed, acknowledgedRaw]);

  const confirmDemoSafe = useCallback(() => {
    setAcknowledgedDemo(true);
    setRevealed(false);
    setWarning(null);
    update({ playing: true });
  }, [update]);

  const confirmDemoWithRaw = useCallback(() => {
    setAcknowledgedDemo(true);
    setAcknowledgedRaw(true);
    setRevealed(true);
    setWarning(null);
    update({ playing: true });
  }, [update]);

  const confirmRevealRaw = useCallback(() => {
    setAcknowledgedRaw(true);
    setRevealed(true);
    setWarning(null);
  }, []);

  const toggleAudio = useCallback(async (on: boolean) => {
    const engine = engineRef.current;
    setAudioError(null);
    if (!engine) return;
    if (!on) {
      engine.disableAudio();
      setAudioOn(false);
      return;
    }
    try {
      await engine.enableAudio();
      setAudioOn(true);
    } catch (err) {
      setAudioError(err instanceof Error ? err.message : 'Audio unavailable');
      engine.disableAudio();
      setAudioOn(false);
    }
  }, []);

  // ---------------------------------------------------------------- wipe divider
  const setWipeFromClientX = useCallback((clientX: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    setWipe(Math.min(0.98, Math.max(0.02, (clientX - rect.left) / rect.width)));
  }, []);
  const onWipePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setWipeFromClientX(event.clientX);
  };
  const onWipePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.buttons & 1) setWipeFromClientX(event.clientX);
  };
  const onWipeKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const delta = event.key === 'ArrowLeft' ? -0.05 : event.key === 'ArrowRight' ? 0.05 : 0;
    if (event.key === 'Home') setWipe(0.02);
    else if (event.key === 'End') setWipe(0.98);
    else if (delta) setWipe((w) => Math.min(0.98, Math.max(0.02, w + delta)));
    else return;
    event.preventDefault();
  };

  const scenario = studioScenario(settings.scenario);
  const engineScenario = SYNTHETIC_SCENARIOS[settings.scenario];
  const hazardExpected = expectedHazard(settings.scenario, settings.speed);
  const unguarded = settings.mode === 'passthrough';
  const rawVeiled = !revealed;
  const outVeiled = !revealed && unguarded;
  const raw = snapshot?.raw;
  const guarded = snapshot?.guarded;
  const proofStatus = snapshot?.proofStatus ?? 'warming';
  const proofLive = proofStatus === 'live';
  const idlePaused = !settings.playing && !proofLive && proofStatus !== 'unavailable';
  const guardedTone = proofLive
    ? levelTone(guarded?.hazardLevel ?? 0)
    : proofStatus === 'unavailable'
      ? 'hazard'
      : proofStatus === 'stale'
        ? 'ramp'
        : 'neutral';
  const guardedLabel = proofLive
    ? levelLabel(guarded?.hazardLevel ?? 0)
    : idlePaused
      ? 'PAUSED'
      : proofStatus === 'unavailable'
        ? 'UNAVAILABLE'
        : proofStatus === 'stale'
          ? 'STALE'
          : 'WARMING';
  const guardedSummary = proofLive
    ? formatReadout('Guarded', guarded?.rate ?? 0, guarded?.hazardLevel ?? 0)
    : idlePaused
      ? 'Guarded: ready'
      : proofStatus === 'unavailable'
        ? 'Guarded: unavailable'
        : proofStatus === 'stale'
          ? 'Guarded: stale'
          : 'Guarded: warming up';
  const wipeMode = view === 'wipe';
  const lookaheadNote = `+${settings.lookaheadMs} ms`;
  const showStartOverlay = engineState === 'ready' && !settings.playing && !acknowledgedDemo && !outVeiled;

  return (
    <div className="live" data-testid="live-workspace">
      <div className="scenario-strip">
        <div className="scenario-pills" role="group" aria-label="Scenario picker">
          {STUDIO_SCENARIOS.map((s) => {
            const activeScenario = s.id === settings.scenario;
            const hazard = expectedHazard(s.id, settings.speed);
            return (
              <button
                key={s.id}
                type="button"
                className="pill"
                aria-pressed={activeScenario}
                data-scenario={s.id}
                title={s.tag}
                onClick={() => update({ scenario: s.id })}
              >
                <span className={`pill__dot pill__dot--${hazard ? 'hazard' : 'safe'}`} aria-hidden="true" />
                <span className="pill__label">{s.label}</span>
              </button>
            );
          })}
        </div>
        <div className="scenario-line" data-testid="scenario-note">
          <p className="scenario-line__text">
            <strong>{scenario.label}:</strong> {scenario.note}
          </p>
          <div className="scenario-line__end">
            {scenario.id === 'slow-pulse' ? (
              <Segmented<PlaybackSpeed>
                label="Quick playback speed"
                size="sm"
                value={settings.speed}
                options={[
                  { value: 1, label: '1×' },
                  { value: 2, label: '2×' },
                ]}
                onChange={(speed) => update({ speed })}
              />
            ) : null}
            <Chip tone={hazardExpected ? 'hazard' : 'safe'}>
              {scenario.expect === 'rate-dependent'
                ? `Expected at ${settings.speed}×: ${hazardExpected ? 'hazard' : 'clean'}`
                : `Expected: ${hazardExpected ? 'hazard' : 'clean'}`}
            </Chip>
          </div>
        </div>
      </div>

      <div className="stage-wrap">
        <div
          ref={stageRef}
          className={`stage ${wipeMode ? 'stage--wipe' : 'stage--side'}`}
          data-testid="stage"
          data-view={view}
        >
          <figure
            className="panel panel--raw"
            style={wipeMode ? { clipPath: `inset(0 ${((1 - wipe) * 100).toFixed(2)}% 0 0)` } : undefined}
          >
            <figcaption className="panel__bar">
              <span className="panel__title">Raw Source</span>
              <span className="panel__meta">time-aligned input</span>
            </figcaption>
            <div className="panel__screen">
              <canvas ref={rawCanvasRef} className="panel__canvas" aria-label="Raw synthetic source" />
              {rawVeiled ? (
                <div className="veil" data-testid="raw-veil">
                  <TriangleAlert size={18} strokeWidth={1.75} aria-hidden="true" />
                  <p className="veil__title">Raw flashing hidden</p>
                  <p className="veil__text">
                    Unmitigated output{engineScenario.flashHz > 0 ? ` (up to ${engineScenario.flashHz} Hz)` : ''}.
                    Analysis runs behind the veil.
                  </p>
                  <button type="button" className="btn btn--ghost btn--sm" onClick={requestRevealToggle}>
                    <Eye size={13} aria-hidden="true" /> Show raw source
                  </button>
                </div>
              ) : null}
            </div>
            <footer className="readout" data-testid="raw-readout">
              <span className="readout__value">{formatRate(raw?.rate ?? 0)}</span>
              <span className="readout__unit">flashes/s</span>
              <Chip tone={levelTone(raw?.hazardLevel ?? 0)}>{levelLabel(raw?.hazardLevel ?? 0)}</Chip>
              <span className="readout__peak">peak {formatRate(snapshot?.peakRaw ?? 0)}</span>
            </footer>
          </figure>

          <figure className="panel panel--out">
            <figcaption className="panel__bar">
              <span className="panel__title">
                <ShieldCheck size={14} strokeWidth={2} aria-hidden="true" /> SafeView Guarded
              </span>
              <span className="panel__meta">
                {MODE_LABELS[settings.mode]} · {lookaheadNote}
              </span>
            </figcaption>
            <div className="panel__screen">
              <canvas
                key={forceCanvas2D ? 'out-2d' : 'out-gl'}
                ref={outCanvasRef}
                className="panel__canvas"
                aria-label="SafeView guarded output"
              />
              {showStartOverlay ? (
                <div className="veil veil--start" data-testid="start-overlay">
                  <ShieldCheck size={20} strokeWidth={1.75} className="veil__icon--safe" aria-hidden="true" />
                  <p className="veil__title">Ready to test live guard</p>
                  <p className="veil__text">
                    Starts paused for safety. Demo scenarios contain rapid flashing lights.
                  </p>
                  <button
                    type="button"
                    className="btn btn--primary"
                    data-testid="start-demo"
                    onClick={requestPlayToggle}
                  >
                    <Play size={14} aria-hidden="true" /> Start live demo
                  </button>
                </div>
              ) : null}
              {outVeiled ? (
                <div className="veil" data-testid="out-veil">
                  <TriangleAlert size={18} strokeWidth={1.75} aria-hidden="true" />
                  <p className="veil__title">Mitigation is off</p>
                  <p className="veil__text">With the guard bypassed, this panel flashes too.</p>
                  <button type="button" className="btn btn--ghost btn--sm" onClick={requestRevealToggle}>
                    <Eye size={13} aria-hidden="true" /> Show anyway
                  </button>
                </div>
              ) : null}
              {engineState === 'loading' ? <div className="screen-note">Loading WASM core…</div> : null}
              {engineState === 'error' ? (
                <div className="screen-note screen-note--error" role="alert">
                  Engine failed to start: {error}
                </div>
              ) : null}
            </div>
            <footer className="readout" data-testid="guarded-readout">
              <span className="readout__value">{proofLive ? formatRate(guarded?.rate ?? 0) : '—'}</span>
              <span className="readout__unit">flashes/s</span>
              <Chip tone={guardedTone}>{guardedLabel}</Chip>
              <span className="readout__peak">peak {proofLive ? formatRate(snapshot?.peakGuarded ?? 0) : '—'}</span>
            </footer>
          </figure>

          {wipeMode ? (
            <div
              className="wipe-handle"
              role="slider"
              tabIndex={0}
              aria-label="Split position"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(wipe * 100)}
              style={{ left: `${wipe * 100}%` }}
              onPointerDown={onWipePointerDown}
              onPointerMove={onWipePointerMove}
              onKeyDown={onWipeKey}
            >
              <span className="wipe-handle__grip" aria-hidden="true" />
            </div>
          ) : null}
        </div>

        <div className="proof" data-testid="proof">
          <p className="proof__line">
            <span className={`proof__side proof__side--${levelTone(raw?.hazardLevel ?? 0)}`} data-testid="proof-raw">
              {formatReadout('Raw', raw?.rate ?? 0, raw?.hazardLevel ?? 0)}
            </span>
            <span className="proof__arrow" aria-hidden="true">
              →
            </span>
            <span className={`proof__side proof__side--${guardedTone}`} data-testid="proof-guarded">
              {guardedSummary}
            </span>
          </p>
          <Chip tone={snapshot?.badge.tone ?? 'neutral'} testId="guard-badge">
            {snapshot?.badge.label ?? 'LOADING'}
          </Chip>
        </div>
      </div>

      <section className="toolbar" aria-label="Guard controls">
        <div className="toolbar__row">
          <div className="transport">
            <button
              type="button"
              className="btn btn--primary btn--icon"
              aria-label={settings.playing ? 'Pause' : 'Play'}
              data-testid="play-toggle"
              onClick={requestPlayToggle}
            >
              {settings.playing ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="btn btn--icon"
              aria-label="Restart scenario"
              title="Restart scenario"
              onClick={() => engineRef.current?.restart()}
            >
              <RotateCcw size={14} aria-hidden="true" />
            </button>
            <BurstMap scenarioId={settings.scenario} time={snapshot?.displayedMediaSec ?? 0} />
            <span className="transport__time mono">
              {(snapshot?.displayedMediaSec ?? 0).toFixed(1)}s
            </span>
          </div>

          <Segmented<MitigationMode>
            label="Mitigation mode"
            testId="mode"
            value={settings.mode}
            options={MODE_ORDER.map((mode) => ({ value: mode, label: MODE_LABELS[mode] }))}
            onChange={(mode) => update({ mode })}
          />

          <div className="toolbar__actions">
            <Switch
              label="Heatmap"
              testId="heatmap-toggle"
              icon={<Grid3x3 size={13} aria-hidden="true" />}
              checked={settings.heatmap}
              onChange={(heatmap) => update({ heatmap })}
            />
            <Segmented<ViewMode>
              label="Split view"
              testId="view"
              size="sm"
              value={view}
              options={[
                { value: 'side', label: <><Columns2 size={13} aria-hidden="true" /> Split</> },
                { value: 'wipe', label: <><SquareSplitHorizontal size={13} aria-hidden="true" /> Wipe</> },
              ]}
              onChange={setView}
            />
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              aria-pressed={revealed}
              data-testid="reveal-toggle"
              onClick={requestRevealToggle}
            >
              {revealed ? <EyeOff size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}
              {revealed ? 'Hide raw' : 'Show raw'}
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              aria-expanded={tuningOpen}
              data-testid="tuning-toggle"
              onClick={() => setTuningOpen((o) => !o)}
            >
              <SlidersHorizontal size={13} aria-hidden="true" />
              Tuning
            </button>
          </div>
        </div>

        {tuningOpen ? (
          <div className="toolbar__tray" data-testid="tuning-tray">
            <Control label="Sensitivity">
              <Segmented<Preset>
                label="Sensitivity preset"
                testId="preset"
                size="sm"
                value={settings.preset}
                options={[
                  { value: 'standard', label: PRESET_LABELS.standard, title: 'WCAG 2.3.1 / BT.1702: >3 flashes/s, ≥25% area' },
                  { value: 'strict', label: PRESET_LABELS.strict, title: '>2 flashes/s, ≥20% area, 7% luminance swing' },
                ]}
                onChange={(preset) => update({ preset })}
              />
            </Control>

            <Control label="Speed">
              <Segmented<PlaybackSpeed>
                label="Playback speed"
                testId="speed"
                size="sm"
                value={settings.speed}
                options={[
                  { value: 1, label: '1×' },
                  { value: 2, label: '2×' },
                ]}
                onChange={(speed) => update({ speed })}
              />
            </Control>

            <Control label="Lookahead" hint={<span className="mono">{settings.lookaheadMs} ms</span>} className="control--wide">
              <input
                type="range"
                className="range"
                aria-label="Lookahead (ms)"
                data-testid="lookahead"
                min={LOOKAHEAD_MIN}
                max={LOOKAHEAD_MAX}
                step={LOOKAHEAD_STEP}
                value={settings.lookaheadMs}
                onChange={(event) => update({ lookaheadMs: Number(event.currentTarget.value) })}
              />
            </Control>

            <Control label="Audio">
              <Switch
                label="Sync clicks"
                testId="audio-toggle"
                icon={audioOn ? <Volume2 size={13} aria-hidden="true" /> : <VolumeX size={13} aria-hidden="true" />}
                checked={audioOn}
                disabled={engineState !== 'ready'}
                onChange={(on) => void toggleAudio(on)}
              />
              {audioError ? <p className="control__error">{audioError}</p> : null}
            </Control>
          </div>
        ) : null}
      </section>

      <TelemetryStrip snapshot={snapshot} />

      {warning ? (
        <div
          className="modal-backdrop"
          data-testid="flash-warning-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) setWarning(null);
          }}
        >
          <div
            className="modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="flash-warning-title"
            aria-describedby="flash-warning-desc"
            data-testid="flash-warning"
          >
            <div className="modal__icon" aria-hidden="true">
              <ShieldAlert size={22} strokeWidth={1.8} />
            </div>
            <h2 id="flash-warning-title" className="modal__title">
              Flashing lights warning
            </h2>
            <p id="flash-warning-desc" className="modal__body">
              {warning.kind === 'demo'
                ? 'This live demo generates rapid flashing light patterns (up to 10 Hz) to test real-time mitigation. Choose whether to keep the raw flashing panel hidden or view both sides.'
                : `Showing the raw source displays unmitigated rapid flashing${engineScenario.flashHz > 0 ? ` (up to ${engineScenario.flashHz} Hz)` : ''} with no protection.`}
            </p>
            <div className="modal__actions">
              {warning.kind === 'demo' ? (
                <>
                  <button
                    ref={modalPrimaryRef}
                    type="button"
                    className="btn btn--primary"
                    data-testid="warning-continue-safe"
                    onClick={confirmDemoSafe}
                  >
                    <ShieldCheck size={14} aria-hidden="true" /> Continue (hide raw strobe)
                  </button>
                  <button
                    type="button"
                    className="btn"
                    data-testid="warning-continue-raw"
                    onClick={confirmDemoWithRaw}
                  >
                    <Eye size={14} aria-hidden="true" /> Continue (show raw + guarded)
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost"
                    data-testid="warning-cancel"
                    onClick={() => setWarning(null)}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  <button
                    ref={modalPrimaryRef}
                    type="button"
                    className="btn btn--primary"
                    data-testid="warning-continue-raw"
                    onClick={confirmRevealRaw}
                  >
                    <Eye size={14} aria-hidden="true" /> Continue &amp; show flashing
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost"
                    data-testid="warning-cancel"
                    onClick={() => setWarning(null)}
                  >
                    Cancel
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Loop map: burst intervals of the scenario with the displayed playhead. */
function BurstMap({ scenarioId, time }: { scenarioId: LiveSettings['scenario']; time: number }) {
  const s = SYNTHETIC_SCENARIOS[scenarioId];
  const d = s.durationSec;
  const flashing = s.flashHz > 0;
  return (
    <svg className="burstmap" viewBox="0 0 200 16" preserveAspectRatio="none" role="img" aria-label="Scenario loop map">
      <rect className="burstmap__track" x="0" y="6" width="200" height="4" rx="2" />
      {s.bursts.map(([a, b]) => (
        <rect
          key={`${a}-${b}`}
          className={flashing ? 'burstmap__burst' : 'burstmap__motion'}
          x={(a / d) * 200}
          y="5"
          width={((b - a) / d) * 200}
          height="6"
          rx="1.5"
        />
      ))}
      <line className="burstmap__head" x1={(time / d) * 200} x2={(time / d) * 200} y1="1" y2="15" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
