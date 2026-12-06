import { ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';
import type { LiveSnapshot } from '../lib/liveEngine';
import { SERIES_LENGTH } from '../lib/liveEngine';
import { formatRate, sparkArea, sparkPath } from '../lib/format';

const W = 600;
const LANE = 44;

interface LaneProps {
  title: string;
  scale: string;
  children: ReactNode;
  legend?: ReactNode;
}

function Lane({ title, scale, children, legend }: LaneProps) {
  return (
    <div className="lane">
      <div className="lane__meta">
        <span className="lane__title">{title}</span>
        <span className="lane__scale">{scale}</span>
      </div>
      <svg className="lane__plot" viewBox={`0 0 ${W} ${LANE}`} preserveAspectRatio="none" aria-hidden="true">
        <line className="lane__grid" x1="0" x2={W} y1={LANE / 2} y2={LANE / 2} vectorEffect="non-scaling-stroke" />
        {children}
      </svg>
      {legend ? <div className="lane__legend">{legend}</div> : null}
    </div>
  );
}

/** Collapsible 8 s telemetry drawer (rendered at ~10 Hz from engine snapshots). */
export function TelemetryStrip({ snapshot }: { snapshot: LiveSnapshot | null }) {
  const series = snapshot?.series;
  const opts = { width: W, height: LANE, slots: SERIES_LENGTH };
  const rateMax = 12;
  const limit = snapshot?.settings.preset === 'strict' ? 2 : 3;
  const limitY = LANE - (limit / rateMax) * LANE;
  const t = snapshot?.telemetry;
  const rendererLabel = t?.renderer === 'webgl2' ? 'WebGL2' : t?.renderer === 'canvas2d' ? 'Canvas 2D' : 'WASM';
  const dampPct = Math.round((snapshot?.dampingStrength ?? 0) * 100);

  return (
    <details className="drawer" data-testid="telemetry">
      <summary className="drawer__summary">
        <span className="drawer__title">Live telemetry</span>
        <span className="drawer__meta mono">
          {rendererLabel} · damp {dampPct}% · {t?.queueDepth ?? 0} fr queue · {(t?.analysisFps ?? 0).toFixed(0)} fps
        </span>
        <ChevronDown size={15} className="drawer__chev" aria-hidden="true" />
      </summary>
      <div className="drawer__body drawer__body--flush">
        <dl className="telemetry__stats">
          <div>
            <dt>Envelope</dt>
            <dd>{dampPct}%</dd>
          </div>
          <div>
            <dt>Red desat</dt>
            <dd>{Math.round((snapshot?.redDesatStrength ?? 0) * 100)}%</dd>
          </div>
          <div>
            <dt>Queue</dt>
            <dd>{t?.queueDepth ?? 0} fr</dd>
          </div>
          <div>
            <dt>Analysis</dt>
            <dd>{(t?.analysisFps ?? 0).toFixed(0)} fps</dd>
          </div>
          <div>
            <dt>Renderer</dt>
            <dd>{rendererLabel}</dd>
          </div>
        </dl>
        <div className="telemetry__lanes">
          <Lane
            title="Luminance"
            scale="0–1 linear"
            legend={
              <>
                <span className="key key--raw">Raw</span>
                <span className="key key--out">Guarded</span>
              </>
            }
          >
            {series ? (
              <>
                <path className="trace trace--raw" d={sparkPath(series.rawLuma, { ...opts, max: 1 })} vectorEffect="non-scaling-stroke" />
                <path className="trace trace--out" d={sparkPath(series.outLuma, { ...opts, max: 1 })} vectorEffect="non-scaling-stroke" />
              </>
            ) : null}
          </Lane>
          <Lane title="Damping" scale="envelope 0–1" legend={<span className="key key--damp">Planned envelope</span>}>
            {series ? (
              <>
                <path className="fill fill--damp" d={sparkArea(series.damping, { ...opts, max: 1 })} />
                <path className="trace trace--damp" d={sparkPath(series.damping, { ...opts, max: 1 })} vectorEffect="non-scaling-stroke" />
              </>
            ) : null}
          </Lane>
          <Lane
            title="Flash rate"
            scale={`0–${rateMax}/s · >${limit}`}
            legend={
              <>
                <span className="key key--raw">Raw {formatRate(snapshot?.raw.rate ?? 0)}</span>
                <span className="key key--out">
                  Guarded {snapshot?.proofStatus === 'live' ? formatRate(snapshot.guarded.rate) : '—'}
                </span>
              </>
            }
          >
            <line className="lane__limit" x1="0" x2={W} y1={limitY} y2={limitY} vectorEffect="non-scaling-stroke" />
            {series ? (
              <>
                <path className="trace trace--raw" d={sparkPath(series.rawRate, { ...opts, max: rateMax })} vectorEffect="non-scaling-stroke" />
                <path className="trace trace--out" d={sparkPath(series.outRate, { ...opts, max: rateMax })} vectorEffect="non-scaling-stroke" />
              </>
            ) : null}
          </Lane>
        </div>
      </div>
    </details>
  );
}
