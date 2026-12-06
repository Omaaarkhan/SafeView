import { Download, FileJson, Film, Grid3x3, Lock, ScanLine, Upload, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  GRID_H,
  GRID_W,
  auditVideoElement,
  drawHeatmapOverlay,
  formatTimecode,
  type AuditProgress,
  type AuditReport,
  type Preset,
} from '@safeview/web-engine';
import { Chip, Control, Segmented, Switch } from '../components/Segmented';
import {
  ACCEPTED_VIDEO,
  AuditSeries,
  binTimeline,
  downloadText,
  exportFileName,
  formatBytes,
  isProbablyVideo,
  reportToHtml,
  reportToJson,
  summarizeReport,
  type TimelineBin,
} from '../lib/audit';
import { createCore } from '../lib/core';
import { PRESET_LABELS, formatPercent, formatSeconds, hazardKindLabel } from '../lib/format';
import { Timeline } from './Timeline';

type Phase = 'empty' | 'ready' | 'scanning' | 'done' | 'error';
type SampleFps = 24 | 30 | 60;

const BINS = 480;
const UI_MS = 150;

interface LoadedFile {
  file: File;
  url: string;
}

export function Auditor() {
  const [loaded, setLoaded] = useState<LoadedFile | null>(null);
  const [phase, setPhase] = useState<Phase>('empty');
  const [preset, setPreset] = useState<Preset>('standard');
  const [sampleFps, setSampleFps] = useState<SampleFps>(60);
  const [progress, setProgress] = useState<AuditProgress | null>(null);
  const [report, setReport] = useState<AuditReport | null>(null);
  const [bins, setBins] = useState<TimelineBin[]>([]);
  const [duration, setDuration] = useState(0);
  const [aspect, setAspect] = useState(16 / 9);
  const [selected, setSelected] = useState<number | null>(null);
  const [showHeatmap, setShowHeatmap] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const previewRef = useRef<HTMLVideoElement>(null);
  const scanRef = useRef<HTMLVideoElement>(null);
  const heatRef = useRef<HTMLCanvasElement>(null);
  const playheadRef = useRef<SVGLineElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const seriesRef = useRef<AuditSeries>(new AuditSeries());
  const progressRef = useRef<AuditProgress | null>(null);

  // Release the object URL and stop any scan when the file changes or the tab unmounts.
  useEffect(() => {
    const url = loaded?.url;
    return () => {
      abortRef.current?.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [loaded]);

  const acceptFile = useCallback((file: File | null | undefined) => {
    if (!file) return;
    if (!isProbablyVideo(file)) {
      setError(`“${file.name}” does not look like a video file. Use MP4, WebM or MOV.`);
      return;
    }
    abortRef.current?.abort();
    seriesRef.current = new AuditSeries();
    setLoaded({ file, url: URL.createObjectURL(file) });
    setReport(null);
    setBins([]);
    setProgress(null);
    setSelected(null);
    setDuration(0);
    setError(null);
    setPhase('ready');
  }, []);

  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    acceptFile(event.dataTransfer.files?.[0]);
  };

  const onPick = (event: ChangeEvent<HTMLInputElement>) => {
    acceptFile(event.currentTarget.files?.[0]);
    event.currentTarget.value = '';
  };

  // Throttled UI refresh while scanning (progress + live timeline).
  useEffect(() => {
    if (phase !== 'scanning') return;
    const id = window.setInterval(() => {
      setProgress(progressRef.current);
      const d = scanRef.current?.duration;
      const span = Number.isFinite(d) && d ? d : seriesRef.current.lastTime;
      setBins(binTimeline(seriesRef.current, span, BINS));
    }, UI_MS);
    return () => window.clearInterval(id);
  }, [phase]);

  const startScan = useCallback(async () => {
    const video = scanRef.current;
    if (!loaded || !video) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const series = new AuditSeries();
    seriesRef.current = series;
    progressRef.current = null;
    setReport(null);
    setSelected(null);
    setBins([]);
    setProgress(null);
    setError(null);
    setPhase('scanning');
    try {
      const core = await createCore(preset);
      const result = await auditVideoElement(video, {
        core,
        preset,
        fileName: loaded.file.name,
        sampleFps,
        signal: controller.signal,
        onProgress: (p) => {
          progressRef.current = p;
        },
        onSample: (sample) => series.push(sample.timeSec, sample.metrics),
      });
      if (abortRef.current !== controller) return; // superseded by a newer file / scan
      const span = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : result.durationSec;
      setDuration(span);
      setBins(binTimeline(series, span, BINS));
      setProgress(progressRef.current);
      setReport(result);
      setPhase('done');
    } catch (err) {
      if (abortRef.current !== controller) return;
      if ((err as Error)?.name === 'AbortError') {
        setPhase('ready');
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setPhase('error');
    }
  }, [loaded, preset, sampleFps]);

  const cancelScan = () => abortRef.current?.abort();

  // Preview playhead: moved imperatively so playback never re-renders the auditor.
  useEffect(() => {
    const video = previewRef.current;
    if (!video || !loaded) return;
    let raf = 0;
    const place = () => {
      const line = playheadRef.current;
      const d = video.duration;
      if (line && Number.isFinite(d) && d > 0) {
        const xPos = String((video.currentTime / d) * 1000);
        line.setAttribute('x1', xPos);
        line.setAttribute('x2', xPos);
      }
    };
    const loop = () => {
      place();
      raf = requestAnimationFrame(loop);
    };
    const onPlay = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(loop);
    };
    const onStop = () => {
      cancelAnimationFrame(raf);
      place();
    };
    const onMeta = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) setAspect(video.videoWidth / video.videoHeight);
      if (Number.isFinite(video.duration)) setDuration(video.duration);
      place();
    };
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onStop);
    video.addEventListener('seeked', onStop);
    video.addEventListener('timeupdate', place);
    video.addEventListener('loadedmetadata', onMeta);
    return () => {
      cancelAnimationFrame(raf);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onStop);
      video.removeEventListener('seeked', onStop);
      video.removeEventListener('timeupdate', place);
      video.removeEventListener('loadedmetadata', onMeta);
    };
  }, [loaded, phase]);

  // Selected window's 48×27 spatial peak heatmap over the preview.
  useEffect(() => {
    const canvas = heatRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const win = selected !== null ? report?.windows[selected] : undefined;
    if (!win || !showHeatmap) return;
    drawHeatmapOverlay(ctx, win.peakHeatmap, report?.gridWidth ?? GRID_W, report?.gridHeight ?? GRID_H, canvas.width, canvas.height, {
      opacity: 0.72,
      threshold: 8,
      gridLines: true,
    });
  }, [selected, report, showHeatmap, aspect]);

  const seek = useCallback((timeSec: number) => {
    const video = previewRef.current;
    if (!video) return;
    video.currentTime = timeSec;
  }, []);

  const selectWindow = useCallback(
    (index: number) => {
      const win = report?.windows[index];
      if (!win) return;
      setSelected(index);
      previewRef.current?.pause();
      seek(win.startSec);
    },
    [report, seek],
  );

  const kpis = report ? summarizeReport(report, seriesRef.current.lastTime) : null;
  const scanning = phase === 'scanning';
  const fraction = scanning ? (progress?.fraction ?? 0) : report ? (report.aborted ? (progress?.fraction ?? 0) : 1) : 0;
  const limit = preset === 'strict' ? 2 : 3;

  return (
    <div className="auditor" data-testid="auditor-workspace">
      <section
        className={`dropzone ${dragging ? 'is-dragging' : ''} ${loaded ? 'has-file' : ''}`}
        aria-label="Video file"
        data-testid="dropzone"
        onDragOver={(event) => {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={onDrop}
      >
        <div className="dropzone__body">
          <Upload size={18} strokeWidth={1.75} aria-hidden="true" />
          <div>
            <p className="dropzone__title">
              {loaded ? loaded.file.name : 'Drop a video to audit'}
              {loaded ? <span className="dropzone__size">{formatBytes(loaded.file.size)}</span> : null}
            </p>
            <p className="dropzone__hint">MP4, WebM or MOV, decoded by your browser. Any length.</p>
          </div>
          <button type="button" className="btn" onClick={() => inputRef.current?.click()}>
            <Film size={14} aria-hidden="true" /> {loaded ? 'Choose another' : 'Choose file'}
          </button>
          <input
            ref={inputRef}
            type="file"
            accept={ACCEPTED_VIDEO}
            className="visually-hidden"
            data-testid="file-input"
            aria-label="Choose a video file"
            onChange={onPick}
          />
        </div>
        <p className="privacy" data-testid="privacy-note">
          <Lock size={12} aria-hidden="true" /> Files never leave your device. Decoding and analysis run locally in this
          tab with WebAssembly. Nothing is uploaded.
        </p>
      </section>

      <section className="deck deck--audit" aria-label="Audit settings">
        <Control label="Sensitivity">
          <Segmented<Preset>
            label="Audit preset"
            testId="audit-preset"
            value={preset}
            options={[
              { value: 'standard', label: PRESET_LABELS.standard },
              { value: 'strict', label: PRESET_LABELS.strict },
            ]}
            onChange={setPreset}
          />
        </Control>
        <Control label="Sample rate">
          <Segmented<SampleFps>
            label="Sample FPS"
            testId="audit-fps"
            value={sampleFps}
            options={[
              { value: 24, label: '24' },
              { value: 30, label: '30' },
              { value: 60, label: '60' },
            ]}
            onChange={setSampleFps}
          />
        </Control>
        <Control label="Scan" className="control--grow" hint={scanning && progress ? `${formatTimecode(progress.timeSec)} · ${progress.analyzedFrames} frames` : undefined}>
          <div className="scanbar">
            {scanning ? (
              <button type="button" className="btn" data-testid="cancel-scan" onClick={cancelScan}>
                <X size={14} aria-hidden="true" /> Cancel
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--primary"
                data-testid="start-scan"
                disabled={!loaded}
                onClick={() => void startScan()}
              >
                <ScanLine size={14} aria-hidden="true" /> {report ? 'Re-scan' : 'Scan video'}
              </button>
            )}
            <div
              className="progress"
              role="progressbar"
              aria-label="Scan progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(fraction * 100)}
            >
              <div className="progress__fill" style={{ width: `${(fraction * 100).toFixed(1)}%` }} />
            </div>
            <span className="mono progress__pct">{Math.round(fraction * 100)}%</span>
          </div>
        </Control>
      </section>

      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      {kpis ? (
        <section className="kpis" aria-label="Audit summary" data-testid="kpis">
          <Kpi label="Duration scanned" value={formatSeconds(kpis.scannedSec)} sub={report?.aborted ? `of ${formatSeconds(kpis.durationSec)}` : `${report?.analyzedFrames ?? 0} frames`} />
          <Kpi label="Violation windows" value={String(kpis.windows)} sub={`${formatSeconds(kpis.totalHazardSec, 2)} total`} />
          <Kpi label="Peak flashes/s" value={kpis.peakFlashesPerSec.toFixed(0)} sub={`limit >${limit}`} />
          <Kpi label="Max affected area" value={formatPercent(kpis.maxAreaPct)} sub="of frame" />
          <Kpi label="Hazard types" value={kpis.hazardTypes} sub={kpis.hazardKindNames.length ? 'detected' : 'none detected'} small />
          <div className="kpi kpi--verdict">
            <span className="kpi__label">Verdict</span>
            <Chip tone={kpis.verdictTone} testId="verdict">
              {kpis.verdict}
            </Chip>
            <span className="kpi__sub">
              {PRESET_LABELS[report!.preset]} · {report!.sampleFps.toFixed(0)} fps (≤{(report!.sampleFps / 2).toFixed(0)} Hz)
            </span>
          </div>
        </section>
      ) : null}

      {loaded ? (
        <section className="review" aria-label="Review">
          <div className="preview" style={{ aspectRatio: String(aspect) }}>
            <video ref={previewRef} className="preview__video" src={loaded.url} controls playsInline preload="metadata" />
            <canvas ref={heatRef} className="preview__heat" width={480} height={Math.round(480 / aspect)} aria-hidden="true" />
          </div>
          <div className="review__side">
            <div className="section-head">
              <h2 className="eyebrow">Violation windows</h2>
              <Switch
                label="Peak heatmap"
                icon={<Grid3x3 size={13} aria-hidden="true" />}
                checked={showHeatmap}
                onChange={setShowHeatmap}
              />
            </div>
            {report && report.windows.length > 0 ? (
              <ol className="windows" data-testid="window-list">
                {report.windows.map((w, i) => (
                  <li key={`${w.startSec}-${i}`}>
                    <button type="button" className="window-row" aria-pressed={selected === i} onClick={() => selectWindow(i)}>
                      <span className="window-row__idx mono">{String(i + 1).padStart(2, '0')}</span>
                      <span className="window-row__tc mono">
                        {formatTimecode(w.startSec)} – {formatTimecode(w.endSec)}
                      </span>
                      <span className="window-row__stat mono">{w.peakFlashesPerSec}/s</span>
                      <span className="window-row__stat mono">{w.maxAreaPct.toFixed(0)}%</span>
                      <span className="window-row__kind">{hazardKindLabel(w.hazardKind)}</span>
                    </button>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="empty-note">
                {scanning
                  ? 'Scanning… windows appear when the scan completes.'
                  : report
                    ? `No violation windows found at ${report.sampleFps.toFixed(0)} fps sampling (may miss flicker faster than ${(report.sampleFps / 2).toFixed(0)} Hz).`
                    : 'Run a scan to list violation windows.'}
              </p>
            )}
            {report ? (
              <div className="exports">
                <button
                  type="button"
                  className="btn"
                  data-testid="export-json"
                  onClick={() => downloadText(reportToJson(report), exportFileName(report.fileName, 'json'), 'application/json')}
                >
                  <FileJson size={14} aria-hidden="true" /> Export JSON
                </button>
                <button
                  type="button"
                  className="btn"
                  data-testid="export-html"
                  onClick={() => downloadText(reportToHtml(report), exportFileName(report.fileName, 'html'), 'text/html')}
                >
                  <Download size={14} aria-hidden="true" /> Export printable HTML report
                </button>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {loaded && (bins.length > 0 || scanning) ? (
        <section className="timeline-card" aria-label="Luminance and risk timeline">
          <div className="section-head">
            <h2 className="eyebrow">Luminance &amp; risk timeline</h2>
            <span className="section-head__aside">Click to seek · click a red window to inspect its heatmap</span>
          </div>
          <Timeline
            bins={bins}
            durationSec={duration || (scanRef.current?.duration ?? 0)}
            windows={report?.windows ?? []}
            selected={selected}
            scannedFraction={fraction}
            limit={limit}
            onSeek={seek}
            onSelectWindow={selectWindow}
            playheadRef={playheadRef}
          />
        </section>
      ) : null}

      {/* Dedicated, muted decode target for the scanner so the preview stays interactive. */}
      {loaded ? <video ref={scanRef} className="scan-video" src={loaded.url} muted playsInline preload="auto" aria-hidden="true" /> : null}
    </div>
  );
}

function Kpi({ label, value, sub, small }: { label: string; value: string; sub?: string; small?: boolean }) {
  return (
    <div className="kpi">
      <span className="kpi__label">{label}</span>
      <span className={`kpi__value ${small ? 'kpi__value--small' : ''}`}>{value}</span>
      {sub ? <span className="kpi__sub">{sub}</span> : null}
    </div>
  );
}
