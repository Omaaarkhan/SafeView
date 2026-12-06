import { useMemo, useState, type MouseEvent, type RefObject } from 'react';
import { formatTimecode, type AuditWindow } from '@safeview/web-engine';
import type { TimelineBin } from '../lib/audit';
import { formatRate } from '../lib/format';

const W = 1000;
const LUMA_H = 64;
const RATE_H = 64;
const RISK_H = 14;
const GAP = 10;
const AXIS_H = 18;
const H = LUMA_H + GAP + RATE_H + GAP + RISK_H + AXIS_H;
const RATE_Y = LUMA_H + GAP;
const RISK_Y = RATE_Y + RATE_H + GAP;

interface TimelineProps {
  bins: TimelineBin[];
  durationSec: number;
  windows: readonly AuditWindow[];
  selected: number | null;
  /** Fraction of the media already scanned (0..1), shades the unscanned tail. */
  scannedFraction: number;
  limit: number;
  onSeek: (timeSec: number) => void;
  onSelectWindow: (index: number) => void;
  /** Imperatively-updated playhead (moved by the preview video without React renders). */
  playheadRef: RefObject<SVGLineElement | null>;
}

function niceTicks(duration: number): number[] {
  if (!(duration > 0)) return [];
  const targets = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = targets.find((t) => duration / t <= 8) ?? 3600;
  const ticks: number[] = [];
  for (let t = 0; t <= duration + 1e-9; t += step) ticks.push(t);
  return ticks;
}

/** Luminance & risk timeline with violation windows; click to seek, click a window to inspect it. */
export function Timeline({
  bins,
  durationSec,
  windows,
  selected,
  scannedFraction,
  limit,
  onSeek,
  onSelectWindow,
  playheadRef,
}: TimelineProps) {
  const [hover, setHover] = useState<{ x: number; bin: TimelineBin } | null>(null);
  const duration = durationSec > 0 ? durationSec : 1;
  const x = (t: number) => (t / duration) * W;
  const rateMax = Math.max(12, Math.ceil(Math.max(0, ...bins.map((b) => b.rateMax)) / 4) * 4);

  const paths = useMemo(() => {
    const n = bins.length;
    if (n === 0) return { band: '', mean: '', rate: '' };
    const bw = W / n;
    let band = '';
    let top = '';
    let bottom = '';
    let mean = '';
    let rate = '';
    let started = false;
    for (let i = 0; i < n; i += 1) {
      const b = bins[i];
      if (!b.filled) {
        if (started) break; // unscanned tail
        continue;
      }
      const cx = (i + 0.5) * bw;
      top += `${top ? 'L' : 'M'}${cx.toFixed(1)} ${(LUMA_H - b.lumaMax * LUMA_H).toFixed(1)}`;
      bottom = `L${cx.toFixed(1)} ${(LUMA_H - b.lumaMin * LUMA_H).toFixed(1)}${bottom}`;
      mean += `${mean ? 'L' : 'M'}${cx.toFixed(1)} ${(LUMA_H - b.lumaMean * LUMA_H).toFixed(1)}`;
      const ry = RATE_Y + RATE_H - (Math.min(b.rateMax, rateMax) / rateMax) * RATE_H;
      rate += `${rate ? 'L' : 'M'}${(i * bw).toFixed(1)} ${ry.toFixed(1)}L${((i + 1) * bw).toFixed(1)} ${ry.toFixed(1)}`;
      started = true;
    }
    if (top) band = `${top}${bottom}Z`;
    return { band, mean, rate };
  }, [bins, rateMax]);

  const timeAt = (event: MouseEvent<SVGSVGElement>): number => {
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0;
    return Math.min(Math.max(fraction, 0), 1) * duration;
  };

  const limitY = RATE_Y + RATE_H - (limit / rateMax) * RATE_H;
  const ticks = niceTicks(durationSec);
  const bw = bins.length > 0 ? W / bins.length : W;

  return (
    <div className="timeline" data-testid="timeline">
      <div className="timeline__labels" aria-hidden="true">
        <span style={{ height: LUMA_H }}>Luminance</span>
        <span style={{ height: RATE_H }}>Flashes/s</span>
        <span style={{ height: RISK_H }}>Risk</span>
      </div>
      <div className="timeline__plot">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label="Luminance and risk timeline. Click to seek."
          onClick={(event) => onSeek(timeAt(event))}
          onMouseMove={(event) => {
            const t = timeAt(event);
            const i = Math.min(bins.length - 1, Math.floor((t / duration) * bins.length));
            if (i >= 0 && bins[i]) setHover({ x: x(t), bin: bins[i] });
          }}
          onMouseLeave={() => setHover(null)}
        >
          <rect className="tl-bg" x="0" y="0" width={W} height={LUMA_H} />
          <rect className="tl-bg" x="0" y={RATE_Y} width={W} height={RATE_H} />
          <rect className="tl-bg" x="0" y={RISK_Y} width={W} height={RISK_H} />

          {windows.map((w, i) => (
            <rect
              key={`${w.startSec}-${i}`}
              className={`tl-window ${selected === i ? 'is-selected' : ''}`}
              x={x(w.startSec)}
              y={0}
              width={Math.max(2, x(w.endSec) - x(w.startSec))}
              height={RISK_Y + RISK_H}
              data-testid="timeline-window"
              onClick={(event) => {
                event.stopPropagation();
                onSelectWindow(i);
              }}
            >
              <title>
                {`Window ${i + 1}: ${formatTimecode(w.startSec)} – ${formatTimecode(w.endSec)} · ${w.peakFlashesPerSec} flashes/s · ${w.maxAreaPct.toFixed(1)}% area`}
              </title>
            </rect>
          ))}

          <path className="tl-band" d={paths.band} />
          <path className="tl-mean" d={paths.mean} vectorEffect="non-scaling-stroke" />
          <line className="tl-limit" x1="0" x2={W} y1={limitY} y2={limitY} vectorEffect="non-scaling-stroke" />
          <path className="tl-rate" d={paths.rate} vectorEffect="non-scaling-stroke" />

          {bins.map((b, i) =>
            b.filled && b.riskMax > 0.02 ? (
              <rect
                key={i}
                className={`tl-risk tl-risk--${b.levelMax >= 2 ? 'hazard' : b.levelMax >= 1 ? 'ramp' : 'low'}`}
                x={i * bw}
                y={RISK_Y}
                width={bw + 0.5}
                height={RISK_H}
                opacity={Math.min(1, 0.25 + b.riskMax * 0.75)}
              />
            ) : null,
          )}

          {scannedFraction < 1 ? (
            <rect className="tl-unscanned" x={scannedFraction * W} y="0" width={(1 - scannedFraction) * W} height={RISK_Y + RISK_H} />
          ) : null}

          {ticks.map((t) => (
            <g key={t} className="tl-tick">
              <line x1={x(t)} x2={x(t)} y1={RISK_Y + RISK_H} y2={RISK_Y + RISK_H + 4} vectorEffect="non-scaling-stroke" />
            </g>
          ))}

          {hover ? (
            <line className="tl-hover" x1={hover.x} x2={hover.x} y1="0" y2={RISK_Y + RISK_H} vectorEffect="non-scaling-stroke" />
          ) : null}
          <line ref={playheadRef} className="tl-playhead" x1="0" x2="0" y1="0" y2={RISK_Y + RISK_H} vectorEffect="non-scaling-stroke" />
        </svg>
        <div className="timeline__axis" aria-hidden="true">
          {ticks.map((t) => (
            <span key={t} style={{ left: `${(t / duration) * 100}%` }}>
              {formatTimecode(t).replace(/\.\d+$/, '')}
            </span>
          ))}
        </div>
        {hover ? (
          <div className="timeline__tip" style={{ left: `${(hover.x / W) * 100}%` }} aria-hidden="true">
            <span className="mono">{formatTimecode(hover.bin.t0)}</span>
            <span>Y {hover.bin.filled ? hover.bin.lumaMean.toFixed(2) : '—'}</span>
            <span>{hover.bin.filled ? formatRate(hover.bin.rateMax) : '—'} fl/s</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
