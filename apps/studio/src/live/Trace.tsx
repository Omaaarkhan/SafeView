import { useEffect, useRef } from 'react';
import { SERIES_LENGTH } from '../lib/liveEngine';

interface TraceProps {
  /** Brightness samples, 0..1, oldest first. Non-finite samples leave a gap. */
  values: readonly number[] | undefined;
  /** Changes whenever colours do, so the trace repaints. */
  theme: string;
}

/** Eight seconds of screen brightness as a row of bars, newest at the right. */
export function Trace({ values, theme }: TraceProps) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w <= 0 || h <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.clearRect(0, 0, pw, ph);
    if (!values || values.length === 0) return;
    ctx.fillStyle = getComputedStyle(canvas).color;
    const slot = pw / SERIES_LENGTH;
    const bar = Math.max(1, Math.floor(slot) - (slot >= 3 ? 1 : 0));
    const floor = Math.max(1, Math.round(dpr));
    const offset = SERIES_LENGTH - values.length;
    for (let i = 0; i < values.length; i += 1) {
      const v = values[i];
      if (!Number.isFinite(v)) continue;
      const height = Math.max(floor, Math.round(Math.min(1, Math.max(0, v)) * ph));
      ctx.fillRect(Math.round((offset + i) * slot), ph - height, bar, height);
    }
  }, [values, theme]);

  return <canvas ref={ref} className="trace" aria-hidden="true" />;
}
