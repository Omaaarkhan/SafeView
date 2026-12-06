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

/** Crisp 10-cell ASCII meter bar: `████████░░` scaled against `max`. */
function asciiBar(value: number, max = 10, width = 10): string {
  const filled = Math.max(0, Math.min(width, Math.round((value / max) * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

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

  useEffect(() => {
    if (!active) setWarning(null);
    const engine = engineRef.current;
    if (!engine || engineState !== 'ready') return;
    if (active) engine.start();
    else engine.stop();
    return () => engine.stop();
  }, [active, engineState]);

  useEffect(() => {
    if (engineState !== 'ready' || !active) return;
    const id = window.setInterval(() => {
      const engine = engineRef.current;
      if (engine) setSnapshot(engine.snapshot());
    }, SNAPSHOT_MS);
    return () => window.clearInterval(id);
  }, [engineState, active]);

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
      ? 'STANDBY'
      : proofStatus === 'unavailable'
        ? 'ERR'
        : proofStatus === 'stale'
          ? 'STALE'
          : 'WARM';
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
  const lookaheadNote = `+${settings.lookaheadMs}MS`;
  const showStartOverlay = engineState === 'ready' && !settings.playing && !acknowledgedDemo && !outVeiled;

  return (
    <div className="live" data-testid="live-workspace">
      <div className="frame">
        <div className="scenario-grid" role="group" aria-label="Scenario picker">
          {STUDIO_SCENARIOS.map((s, idx) => {
            const activeScenario = s.id === settings.scenario;
            const hazard = expectedHazard(s.id, settings.speed);
            return (
              <button
                key={s.id}
                type="button"
                className="pill"
                aria-pressed={activeScenario}
                data-scenario={s.id}
                title={s.note}
                onClick={() => update({ scenario: s.id })}
              >
                <span className="pill__num">{String(idx + 1).padStart(2, '0')}</span>
                <span className="pill__label">{s.label}</span>
                <span className="pill__flag" aria-hidden="true">
                  {hazard ? '[!]' : '[·]'}
                </span>
              </button>
            );
          })}
        </div>

        <div className="meta-bar" data-testid="scenario-note">
          <span className="meta-bar__spec">
            {scenario.label.toUpperCase()} ·{' '}
            {scenario.expect === 'rate-dependent'
              ? `EXPECTED @ ${settings.speed}×: ${hazardExpected ? 'HAZARD' : 'CLEAN'}`
              : `EXPECTED: ${hazardExpected ? 'HAZARD' : 'CLEAN'}`}
          </span>
          <div className="meta-bar__end">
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
            <span className="meta-bar__tag">{lookaheadNote} · 48×27 · WASM</span>
          </div>
        </div>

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
              <span className="panel__title">01 // RAW</span>
              <span className="panel__meta">INPUT</span>
            </figcaption>
            <div className="panel__screen">
              <canvas ref={rawCanvasRef} className="panel__canvas" aria-label="Raw synthetic source" />
              {rawVeiled ? (
                <div className="veil veil--dither" data-testid="raw-veil">
                  <div className="ascii-box">
                    <pre className="ascii-art" aria-hidden="true">
                      {'░░▒▒▓▓▒▒░░\n[!] SHIELDED'}
                    </pre>
                    <button type="button" className="btn btn--sm btn--veil" onClick={requestRevealToggle}>
                      SHOW RAW
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
            <footer className="readout" data-testid="raw-readout">
              <span className="readout__value">{formatRate(raw?.rate ?? 0)}</span>
              <span className="readout__unit">/s</span>
              <span className="readout__meter" aria-hidden="true">
                [{asciiBar(raw?.rate ?? 0)}]
              </span>
              <Chip tone={levelTone(raw?.hazardLevel ?? 0)}>{levelLabel(raw?.hazardLevel ?? 0)}</Chip>
              <span className="readout__peak">PK {formatRate(snapshot?.peakRaw ?? 0)}</span>
            </footer>
          </figure>

          <figure className="panel panel--out">
            <figcaption className="panel__bar">
              <span className="panel__title">02 // GUARDED</span>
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
                <div className="veil veil--standby" data-testid="start-overlay">
                  <div className="ascii-box">
                    <pre className="ascii-art" aria-hidden="true">
                      {'▁█▁█▁█  ──▶  ▄▄▄▄▄▄'}
                    </pre>
                    <button
                      type="button"
                      className="btn btn--primary"
                      data-testid="start-demo"
                      onClick={requestPlayToggle}
                    >
                      ▶ START DEMO
                    </button>
                  </div>
                </div>
              ) : null}
              {outVeiled ? (
                <div className="veil veil--dither" data-testid="out-veil">
                  <div className="ascii-box">
                    <pre className="ascii-art" aria-hidden="true">
                      {'[!] GUARD OFF'}
                    </pre>
                    <button type="button" className="btn btn--sm btn--veil" onClick={requestRevealToggle}>
                      SHOW ANYWAY
                    </button>
                  </div>
                </div>
              ) : null}
              {engineState === 'loading' ? <div className="screen-note">LOADING WASM...</div> : null}
              {engineState === 'error' ? (
                <div className="screen-note screen-note--error" role="alert">
                  ERR: {error}
                </div>
              ) : null}
            </div>
            <footer className="readout" data-testid="guarded-readout">
              <span className="readout__value">{proofLive ? formatRate(guarded?.rate ?? 0) : '—'}</span>
              <span className="readout__unit">/s</span>
              <span className="readout__meter" aria-hidden="true">
                [{proofLive ? asciiBar(guarded?.rate ?? 0) : '··········'}]
              </span>
              <Chip tone={guardedTone}>{guardedLabel}</Chip>
              <span className="readout__peak">PK {proofLive ? formatRate(snapshot?.peakGuarded ?? 0) : '—'}</span>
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
            <span className="proof__side" data-testid="proof-raw">
              {formatReadout('Raw', raw?.rate ?? 0, raw?.hazardLevel ?? 0)}
            </span>
            <span className="proof__arrow" aria-hidden="true">
              ──▶
            </span>
            <span className="proof__side" data-testid="proof-guarded">
              {guardedSummary}
            </span>
          </p>
          <Chip tone={snapshot?.badge.tone ?? 'neutral'} testId="guard-badge">
            {snapshot?.badge.label ?? 'LOADING'}
          </Chip>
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
                {settings.playing ? '‖' : '▶'}
              </button>
              <button
                type="button"
                className="btn btn--icon"
                aria-label="Restart scenario"
                title="Restart"
                onClick={() => engineRef.current?.restart()}
              >
                ↺
              </button>
              <BurstMap scenarioId={settings.scenario} time={snapshot?.displayedMediaSec ?? 0} />
              <span className="transport__time">
                {(snapshot?.displayedMediaSec ?? 0).toFixed(1)}S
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
                label="HEATMAP"
                testId="heatmap-toggle"
                checked={settings.heatmap}
                onChange={(heatmap) => update({ heatmap })}
              />
              <Segmented<ViewMode>
                label="Split view"
                testId="view"
                size="sm"
                value={view}
                options={[
                  { value: 'side', label: 'SPLIT' },
                  { value: 'wipe', label: 'WIPE' },
                ]}
                onChange={setView}
              />
              <button
                type="button"
                className="btn btn--sm"
                aria-pressed={revealed}
                data-testid="reveal-toggle"
                onClick={requestRevealToggle}
              >
                {revealed ? 'HIDE RAW' : 'SHOW RAW'}
              </button>
              <button
                type="button"
                className="btn btn--sm"
                aria-expanded={tuningOpen}
                data-testid="tuning-toggle"
                onClick={() => setTuningOpen((o) => !o)}
              >
                {tuningOpen ? '[-] TUNE' : '[+] TUNE'}
              </button>
            </div>
          </div>

          {tuningOpen ? (
            <div className="toolbar__tray" data-testid="tuning-tray">
              <Control label="PRESET">
                <Segmented<Preset>
                  label="Sensitivity preset"
                  testId="preset"
                  size="sm"
                  value={settings.preset}
                  options={[
                    { value: 'standard', label: PRESET_LABELS.standard },
                    { value: 'strict', label: PRESET_LABELS.strict },
                  ]}
                  onChange={(preset) => update({ preset })}
                />
              </Control>

              <Control label="SPEED">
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

              <Control label="LOOKAHEAD" hint={`${settings.lookaheadMs}MS`} className="control--wide">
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

              <Control label="AUDIO">
                <Switch
                  label="CLICKS"
                  testId="audio-toggle"
                  checked={audioOn}
                  disabled={engineState !== 'ready'}
                  onChange={(on) => void toggleAudio(on)}
                />
                {audioError ? <p className="control__error">{audioError}</p> : null}
              </Control>
            </div>
          ) : null}
        </section>
      </div>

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
            <div className="modal__head">
              <span>[!] WARNING</span>
              <span>ESC</span>
            </div>
            <div className="modal__content">
              <h2 id="flash-warning-title" className="modal__title">
                FLASHING LIGHTS
              </h2>
              <p id="flash-warning-desc" className="modal__body">
                {warning.kind === 'demo'
                  ? 'Rapid strobes up to 10 Hz. Continue?'
                  : `Unmitigated flashing${engineScenario.flashHz > 0 ? ` (${engineScenario.flashHz} Hz)` : ''}. Show anyway?`}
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
                      &gt; CONTINUE :: HIDE RAW STROBE
                    </button>
                    <button
                      type="button"
                      className="btn"
                      data-testid="warning-continue-raw"
                      onClick={confirmDemoWithRaw}
                    >
                      &gt; CONTINUE :: SHOW BOTH
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost"
                      data-testid="warning-cancel"
                      onClick={() => setWarning(null)}
                    >
                      CANCEL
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
                      &gt; CONTINUE :: SHOW RAW
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost"
                      data-testid="warning-cancel"
                      onClick={() => setWarning(null)}
                    >
                      CANCEL
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Monochrome loop bar with burst segments and playhead tick. */
function BurstMap({ scenarioId, time }: { scenarioId: LiveSettings['scenario']; time: number }) {
  const s = SYNTHETIC_SCENARIOS[scenarioId];
  const d = s.durationSec;
  const flashing = s.flashHz > 0;
  return (
    <svg className="burstmap" viewBox="0 0 200 16" preserveAspectRatio="none" role="img" aria-label="Scenario loop map">
      <rect className="burstmap__track" x="0" y="7" width="200" height="2" />
      {s.bursts.map(([a, b]) => (
        <rect
          key={`${a}-${b}`}
          className={flashing ? 'burstmap__burst' : 'burstmap__motion'}
          x={(a / d) * 200}
          y="4"
          width={((b - a) / d) * 200}
          height="8"
        />
      ))}
      <line className="burstmap__head" x1={(time / d) * 200} x2={(time / d) * 200} y1="0" y2="16" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
