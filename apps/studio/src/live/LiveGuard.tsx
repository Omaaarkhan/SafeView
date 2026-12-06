import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { SYNTHETIC_SCENARIOS, type MitigationMode, type SyntheticScenarioId } from '@safeview/web-engine';
import { FlashGate } from '../components/FlashGate';
import { Segmented, Toggle } from '../components/Segmented';
import type { Theme } from '../components/useTheme';
import { createCore } from '../lib/core';
import { LOOKAHEAD_MAX, LOOKAHEAD_MIN, LOOKAHEAD_STEP, MODE_ORDER, formatRate, formatReadout, levelLabel } from '../lib/format';
import { DEFAULT_LIVE_SETTINGS, LiveEngine, type LiveSettings, type LiveSnapshot } from '../lib/liveEngine';
import { STUDIO_SCENARIOS } from '../lib/scenarios';
import { AsciiField } from './AsciiField';
import { Trace } from './Trace';

type EngineState = 'loading' | 'ready' | 'error';
/** What the viewer is being asked before anything flashes; `then` is applied if they agree. */
type Gate = { kind: 'demo' } | { kind: 'reveal'; then: 'show-raw' | 'guard-off' } | null;

const SNAPSHOT_MS = 50;

const SCENARIO_NAMES: Record<SyntheticScenarioId, string> = {
  'strobe-8hz': 'strobe',
  'red-8hz': 'red',
  'sine-10hz': 'sine',
  'localized-30': 'corner',
  'pan-clean': 'pan',
  'slow-pulse': 'pulse',
};

const MODE_NAMES: Record<MitigationMode, string> = {
  'smart-damp': 'damp',
  'soft-dim': 'dim',
  blackout: 'blackout',
  passthrough: 'off',
};

interface LiveGuardProps {
  active: boolean;
  theme: Theme;
}

export function LiveGuard({ active, theme }: LiveGuardProps) {
  const rawCanvasRef = useRef<HTMLCanvasElement>(null);
  const outCanvasRef = useRef<HTMLCanvasElement>(null);
  const fieldCanvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<LiveEngine | null>(null);
  const fieldRef = useRef<AsciiField | null>(null);
  const pixelsRef = useRef(false);

  const [settings, setSettings] = useState<LiveSettings>(() => ({ ...DEFAULT_LIVE_SETTINGS, playing: false }));
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const [engineState, setEngineState] = useState<EngineState>('loading');
  const [forceCanvas2D, setForceCanvas2D] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(null);
  const [started, setStarted] = useState(false);
  const [rawAllowed, setRawAllowed] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [gate, setGate] = useState<Gate>(null);
  const [split, setSplit] = useState(0.5);
  const [pixels, setPixels] = useState(false);
  const [map, setMap] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [audioOn, setAudioOn] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  pixelsRef.current = pixels;

  // The character stage.
  useEffect(() => {
    const canvas = fieldCanvasRef.current;
    if (!canvas) return;
    const field = new AsciiField(canvas);
    fieldRef.current = field;
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => field.resize()) : null;
    observer?.observe(canvas);
    void document.fonts?.ready.then(() => field.resize());
    return () => {
      observer?.disconnect();
      field.dispose();
      fieldRef.current = null;
    };
  }, []);

  useEffect(() => {
    fieldRef.current?.setTheme(theme === 'light');
  }, [theme]);

  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    field.mode = started ? 'video' : 'idle';
    field.split = revealed ? split : null;
    field.heat = map && !pixels ? (snapshot?.heat ?? null) : null;
    field.paint();
  }, [started, revealed, split, map, pixels, snapshot]);

  // The guard pipeline.
  useEffect(() => {
    let cancelled = false;
    let engine: LiveEngine | null = null;
    (async () => {
      try {
        const preset = settingsRef.current.preset;
        const [guardCore, proofCore] = await Promise.all([createCore(preset), createCore(preset)]);
        if (cancelled || !rawCanvasRef.current || !outCanvasRef.current) return;
        const rawCanvas = rawCanvasRef.current;
        engine = new LiveEngine({
          rawCanvas,
          outputCanvas: outCanvasRef.current,
          guardCore,
          proofCore,
          settings: settingsRef.current,
          preferWebGL: !forceCanvas2D,
          rawVisible: false,
          onOutputRendered: (output) => {
            if (!pixelsRef.current) fieldRef.current?.frame(output, rawCanvas);
          },
        });
        if (engine.guard.renderer.backend === 'none') {
          engine.dispose();
          engine = null;
          if (!forceCanvas2D) {
            setForceCanvas2D(true);
            return;
          }
          throw new Error('This browser cannot draw the guarded video.');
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
    if (!active) setGate(null);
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

  // Raw pixels only ever reach a canvas after the viewer has agreed to see them.
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setRawVisible(revealed);
    if (revealed && rawCanvasRef.current) fieldRef.current?.sampleRaw(rawCanvasRef.current);
  }, [revealed, engineState]);

  const update = useCallback((partial: Partial<LiveSettings>) => {
    setSettings((prev) => ({ ...prev, ...partial }));
    const engine = engineRef.current;
    if (!engine) return;
    engine.update(partial);
    setSnapshot(engine.snapshot());
  }, []);

  const togglePlay = useCallback(() => {
    if (settingsRef.current.playing) update({ playing: false });
    else if (!started) setGate({ kind: 'demo' });
    else update({ playing: true });
  }, [started, update]);

  const toggleRaw = useCallback(() => {
    if (revealed) setRevealed(false);
    else if (!rawAllowed) setGate({ kind: 'reveal', then: 'show-raw' });
    else setRevealed(true);
  }, [revealed, rawAllowed]);

  const chooseScenario = useCallback(
    (scenario: SyntheticScenarioId) => {
      fieldRef.current?.clear();
      update(started ? { scenario, playing: true } : { scenario });
    },
    [started, update],
  );

  const chooseMode = useCallback(
    (mode: MitigationMode) => {
      // With the guard off the "guarded" side is the raw video, so it needs the same consent.
      if (mode === 'passthrough' && !rawAllowed) setGate({ kind: 'reveal', then: 'guard-off' });
      else update({ mode });
    },
    [rawAllowed, update],
  );

  const startGuardedOnly = useCallback(() => {
    setGate(null);
    setStarted(true);
    update({ playing: true });
  }, [update]);

  const acceptRaw = useCallback(() => {
    const current = gate;
    setGate(null);
    setRawAllowed(true);
    if (current?.kind === 'reveal' && current.then === 'guard-off') {
      update({ mode: 'passthrough' });
      return;
    }
    setRevealed(true);
    if (current?.kind === 'demo') {
      setStarted(true);
      update({ playing: true });
    }
  }, [gate, update]);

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
      setAudioError(err instanceof Error ? err.message : 'Sound is unavailable.');
      engine.disableAudio();
      setAudioOn(false);
    }
  }, []);

  // Space plays and pauses, 1–6 pick a scenario, Escape hides the raw video at once.
  useEffect(() => {
    if (!active) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || gate) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (event.key === 'Escape') {
        setRevealed(false);
        return;
      }
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A' || tag === 'VIDEO') return;
      if (event.key === ' ') {
        event.preventDefault();
        togglePlay();
      } else if (/^[1-6]$/.test(event.key)) {
        chooseScenario(STUDIO_SCENARIOS[Number(event.key) - 1].id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, gate, togglePlay, chooseScenario]);

  const fractionAt = (clientX: number): number | null => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    return (clientX - rect.left) / rect.width;
  };
  const onStagePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (started) return;
    const fraction = fractionAt(event.clientX);
    if (fraction !== null) fieldRef.current?.setPointer(fraction);
  };
  const dragSplit = (event: PointerEvent<HTMLDivElement>) => {
    const fraction = fractionAt(event.clientX);
    if (fraction !== null) setSplit(Math.min(0.96, Math.max(0.04, fraction)));
  };
  const onSplitKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const delta = event.key === 'ArrowLeft' ? -0.04 : event.key === 'ArrowRight' ? 0.04 : 0;
    if (event.key === 'Home') setSplit(0.04);
    else if (event.key === 'End') setSplit(0.96);
    else if (delta) setSplit((s) => Math.min(0.96, Math.max(0.04, s + delta)));
    else return;
    event.preventDefault();
  };

  const scenario = SYNTHETIC_SCENARIOS[settings.scenario];
  const raw = snapshot?.raw;
  const guarded = snapshot?.guarded;
  const proofLive = snapshot?.proofStatus === 'live';
  const rawLevel = levelLabel(raw?.hazardLevel ?? 0);
  const outLevel = levelLabel(guarded?.hazardLevel ?? 0);
  const ready = engineState === 'ready';

  return (
    <div className="live" data-testid="live-workspace" data-engine={engineState}>
      <div
        ref={stageRef}
        className="stage"
        data-testid="stage"
        data-pixels={pixels}
        data-raw={revealed}
        onPointerMove={onStagePointerMove}
      >
        <canvas ref={fieldCanvasRef} className="stage__field" aria-label="Guarded video, drawn in characters" />
        <canvas
          key={forceCanvas2D ? 'out-2d' : 'out-gl'}
          ref={outCanvasRef}
          className="stage__pixels"
          aria-label="Guarded video"
        />
        <canvas
          ref={rawCanvasRef}
          className="stage__pixels stage__pixels--raw"
          style={{ clipPath: `inset(0 ${((1 - split) * 100).toFixed(2)}% 0 0)` }}
          aria-label="Unprotected video"
        />

        {revealed ? (
          <>
            <span className="tag tag--left" data-testid="raw-tag">
              unprotected
            </span>
            <span className="tag tag--right">guarded</span>
            <div
              className="divider"
              role="slider"
              tabIndex={0}
              aria-label="Split between unprotected and guarded video"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(split * 100)}
              style={{ left: `${split * 100}%` }}
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture?.(event.pointerId);
                dragSplit(event);
              }}
              onPointerMove={(event) => {
                if (event.buttons & 1) dragSplit(event);
              }}
              onKeyDown={onSplitKey}
            />
          </>
        ) : null}

        {!started ? (
          <div className="intro" data-testid="intro">
            <h1 className="intro__line">
              Flashing video in.
              <br />
              Steady video out.
            </h1>
            <button type="button" className="button button--solid" data-testid="start-demo" disabled={!ready} onClick={togglePlay}>
              Play the demo
            </button>
          </div>
        ) : null}

        {engineState === 'error' ? (
          <p className="stage__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>

      <div className="meter" aria-label="Flashes per second, measured">
        <div className="meter__row" data-testid="raw-readout" data-level={rawLevel}>
          <span className="meter__value" data-testid="proof-raw" title={formatReadout('In', raw?.rate ?? 0, raw?.hazardLevel ?? 0)}>
            {formatRate(raw?.rate ?? 0)}
          </span>
          <span className="meter__label">
            in<i>flashes/s</i>
          </span>
          <Trace values={snapshot?.series.rawLuma} theme={theme} />
          <span className="meter__state">{started ? rawLevel.toLowerCase() : ''}</span>
        </div>
        <div className="meter__row" data-testid="guarded-readout" data-level={proofLive ? outLevel : 'SAFE'}>
          <span className="meter__value" data-testid="proof-guarded">
            {proofLive ? formatRate(guarded?.rate ?? 0) : '—'}
          </span>
          <span className="meter__label">
            out<i>flashes/s</i>
          </span>
          <Trace values={snapshot?.series.outLuma} theme={theme} />
          <span className="meter__state" data-testid="guard-state">
            {proofLive ? outLevel.toLowerCase() : ''}
          </span>
        </div>
      </div>

      <div className="deck" aria-label="Demo controls">
        <div className="group" role="group" aria-label="Test video" data-testid="scenarios">
          {STUDIO_SCENARIOS.map((s) => (
            <button
              key={s.id}
              type="button"
              className="key"
              aria-pressed={s.id === settings.scenario}
              data-scenario={s.id}
              title={s.label}
              onClick={() => chooseScenario(s.id)}
            >
              {SCENARIO_NAMES[s.id]}
            </button>
          ))}
          {settings.scenario === 'slow-pulse' ? (
            <Toggle
              pressed={settings.speed === 2}
              testId="speed"
              title="Play at double speed: 2.2 flashes a second becomes 4.4"
              onChange={(fast) => update({ speed: fast ? 2 : 1 })}
            >
              2×
            </Toggle>
          ) : null}
        </div>

        <div className="group">
          <button
            type="button"
            className="key key--icon"
            aria-label={settings.playing ? 'Pause' : 'Play'}
            data-testid="play-toggle"
            disabled={!ready}
            onClick={togglePlay}
          >
            <svg viewBox="0 0 12 12" aria-hidden="true">
              {settings.playing ? <path d="M2 1h3v10H2zM7 1h3v10H7z" /> : <path d="M2 1l9 5-9 5z" />}
            </svg>
          </button>
          <button type="button" className="key" disabled={!started} onClick={() => engineRef.current?.restart()}>
            restart
          </button>
        </div>

        <Segmented<MitigationMode>
          label="How the guard removes flashing"
          testId="mode"
          value={settings.mode}
          options={MODE_ORDER.map((mode) => ({ value: mode, label: MODE_NAMES[mode] }))}
          onChange={chooseMode}
        />

        <div className="group">
          <Toggle pressed={revealed} testId="raw-toggle" title="Show the unprotected video beside the guarded one" onChange={toggleRaw}>
            compare
          </Toggle>
          <Toggle
            pressed={map && !pixels}
            disabled={pixels}
            testId="heatmap-toggle"
            title="Number the parts of the picture that are flashing"
            onChange={setMap}
          >
            map
          </Toggle>
          <Toggle pressed={pixels} testId="pixels-toggle" title="Show real pixels instead of characters" onChange={setPixels}>
            pixels
          </Toggle>
          <button
            type="button"
            className="key"
            aria-expanded={moreOpen}
            aria-controls="live-more"
            data-testid="more-toggle"
            onClick={() => setMoreOpen((open) => !open)}
          >
            {moreOpen ? 'less' : 'more'}
          </button>
        </div>

        <div id="live-more" className="deck__more" hidden={!moreOpen} data-testid="more">
          <Toggle
            pressed={settings.preset === 'strict'}
            testId="preset"
            title="Flag more than 2 flashes a second instead of 3"
            onChange={(strict) => update({ preset: strict ? 'strict' : 'standard' })}
          >
            strict
          </Toggle>
          <Toggle pressed={audioOn} testId="audio-toggle" disabled={!ready} title="Click on every flash" onChange={(on) => void toggleAudio(on)}>
            sound
          </Toggle>
          <label className="slider">
            <span>delay</span>
            <input
              type="range"
              data-testid="lookahead"
              min={LOOKAHEAD_MIN}
              max={LOOKAHEAD_MAX}
              step={LOOKAHEAD_STEP}
              value={settings.lookaheadMs}
              onChange={(event) => update({ lookaheadMs: Number(event.currentTarget.value) })}
            />
            <output data-testid="lookahead-value">{settings.lookaheadMs} ms</output>
          </label>
          {audioError ? (
            <span className="deck__error" role="alert">
              {audioError}
            </span>
          ) : null}
        </div>
      </div>

      {gate ? (
        <FlashGate
          kind={gate.kind}
          flashHz={scenario.flashHz}
          onSafe={startGuardedOnly}
          onRaw={acceptRaw}
          onCancel={() => setGate(null)}
        />
      ) : null}
    </div>
  );
}
