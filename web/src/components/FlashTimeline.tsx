"use client";

import { FlashEvent, GraphPoint } from "@/lib/types";

type FlashTimelineProps = {
  points: GraphPoint[];
  events: FlashEvent[];
  durationMs: number;
  onSeek: (ms: number) => void;
  activeMs: number;
};

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(value, high));
}

export function FlashTimeline({
  points,
  events,
  durationMs,
  onSeek,
  activeMs,
}: FlashTimelineProps) {
  const width = 980;
  const height = 220;
  const leftPad = 28;
  const rightPad = 18;
  const topPad = 18;
  const bottomPad = 40;
  const innerWidth = width - leftPad - rightPad;
  const innerHeight = height - topPad - bottomPad;

  const dMs = Math.max(durationMs, 1);

  const severityPath = points
    .map((point, index) => {
      const x = leftPad + (point.tMs / dMs) * innerWidth;
      const y = topPad + (1 - clamp(point.severity, 0, 1)) * innerHeight;
      return `${index === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`;
    })
    .join(" ");

  const confidencePath = points
    .map((point, index) => {
      const x = leftPad + (point.tMs / dMs) * innerWidth;
      const y = topPad + (1 - clamp(point.confidence, 0, 1)) * innerHeight;
      return `${index === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`;
    })
    .join(" ");

  const cursorX = leftPad + (clamp(activeMs, 0, dMs) / dMs) * innerWidth;

  return (
    <div className="timeline-card">
      <div className="timeline-head">
        <h3>Flash Occurrence Graph</h3>
        <p>Severity bands and confidence traces across video runtime.</p>
      </div>
      <div className="timeline-legend" aria-label="Flash timeline legend">
        <span className="legend-item">
          <span className="legend-swatch legend-event-general" />
          General flash interval
        </span>
        <span className="legend-item">
          <span className="legend-swatch legend-event-red" />
          Red flash interval
        </span>
        <span className="legend-item">
          <span className="legend-swatch legend-severity-fill" />
          Severity area
        </span>
        <span className="legend-item">
          <span className="legend-swatch legend-severity-line" />
          Severity trace
        </span>
        <span className="legend-item">
          <span className="legend-swatch legend-confidence-line" />
          Confidence trace
        </span>
      </div>
      <div
        className="timeline-svg-wrap"
        onClick={(event) => {
          const element = event.currentTarget;
          const rect = element.getBoundingClientRect();
          const clickX = clamp(event.clientX - rect.left, 0, rect.width);
          const ratio = clickX / rect.width;
          onSeek(Math.floor(ratio * dMs));
        }}
      >
        <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Flash timeline graph">
          <defs>
            <linearGradient id="severityGradient" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#f24e1e" stopOpacity="0.9" />
              <stop offset="100%" stopColor="#f24e1e" stopOpacity="0.05" />
            </linearGradient>
            <linearGradient id="confidenceGradient" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#42c7ff" stopOpacity="0.95" />
              <stop offset="100%" stopColor="#42c7ff" stopOpacity="0.35" />
            </linearGradient>
          </defs>

          <rect x="0" y="0" width={width} height={height} fill="#0f1320" rx="14" />

          {[0, 0.25, 0.5, 0.75, 1].map((mark) => (
            <line
              key={mark}
              x1={leftPad}
              y1={topPad + mark * innerHeight}
              x2={width - rightPad}
              y2={topPad + mark * innerHeight}
              stroke="#2f374f"
              strokeWidth="1"
            />
          ))}

          {events.map((event) => {
            const x = leftPad + (event.startMs / dMs) * innerWidth;
            const w = Math.max(
              2,
              ((event.endMs - event.startMs) / dMs) * innerWidth,
            );
            return (
              <rect
                key={event.id}
                x={x}
                y={topPad}
                width={w}
                height={innerHeight}
                fill={event.type === "red" ? "#ff3b1f33" : "#f29f0530"}
              />
            );
          })}

          {severityPath.length > 0 ? (
            <path
              d={`${severityPath} L ${width - rightPad} ${height - bottomPad} L ${leftPad} ${height - bottomPad} Z`}
              fill="url(#severityGradient)"
            />
          ) : null}

          {severityPath.length > 0 ? (
            <path d={severityPath} fill="none" stroke="#f27a41" strokeWidth="2.5" />
          ) : null}

          {confidencePath.length > 0 ? (
            <path
              d={confidencePath}
              fill="none"
              stroke="url(#confidenceGradient)"
              strokeWidth="2"
              strokeDasharray="5 4"
            />
          ) : null}

          <line
            x1={cursorX}
            y1={topPad}
            x2={cursorX}
            y2={height - bottomPad}
            stroke="#e8ecf2"
            strokeWidth="1.5"
          />

          <text x={leftPad} y={height - 12} fill="#8ea4d8" fontSize="11">
            0:00
          </text>
          <text x={width - 56} y={height - 12} fill="#8ea4d8" fontSize="11">
            {(durationMs / 1000).toFixed(1)}s
          </text>
        </svg>
      </div>
    </div>
  );
}
