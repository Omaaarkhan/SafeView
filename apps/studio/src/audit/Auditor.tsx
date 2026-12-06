import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  GRID_H,
  GRID_W,
  auditVideoElement,
  formatTimecode,
  type AuditProgress,
  type AuditReport,
  type Preset,
} from '@safeview/web-engine';
import { Segmented, Toggle } from '../components/Segmented';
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
import { formatPercent, formatSeconds, hazardKindLabel } from '../lib/format';
import { AsciiField } from '../live/AsciiField';
import type { Theme } from '../components/useTheme';
import { Timeline } from './Timeline';

type Phase = 'empty' | 'ready' | 'scanning' | 'done' | 'error';
type SampleFps = 24 | 30 | 60;

const BINS = 480;
const UI_MS = 150;

interface LoadedFile {
  file: File;
  url: string;
}

export function Auditor({ theme }: { theme: Theme }) {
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
  const figureRef = useRef<HTMLCanvasElement>(null);
  const fieldRef = useRef<AsciiField | null>(null);
  const seriesRef = useRef<AuditSeries>(new AuditSeries());
  const progressRef = useRef<AuditProgress | null>(null);

  useEffect(() => {
    const url = loaded?.url;
    return () => {
      abortRef.current?.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [loaded]);

  // The empty page draws a stretch of video brightness with one flashing burst flagged.
  const empty = loaded === null;
  useEffect(() => {
    const canvas = figureRef.current;
    if (!empty || !canvas) return;
    const field = new AsciiField(canvas, 'flag');
    field.setTheme(theme === 'light');
    fieldRef.current = field;
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => field.resize()) : null;
    observer?.observe(canvas);
    void document.fonts?.ready.then(() => field.resize());
    return () => {
      observer?.disconnect();
      field.dispose();
      fieldRef.current = null;
    };
  }, [empty, theme]);

  const acceptFile = useCallback((file: File | null | undefined) => {
    if (!file) return;
    if (!isProbablyVideo(file)) {
      setError(`${file.name} does not look like a video. Choose an MP4, WebM or MOV file.`);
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
      if (abortRef.current !== controller) return;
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

  useEffect(() => {
    const canvas = heatRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const win = selected !== null ? report?.windows[selected] : undefined;
    if (!win || !showHeatmap) return;
    // One dot per flagged tile, sized by how hard it flashed. CSS blends it as a difference,
    // so the dots stay visible on any picture without adding a colour.
    const gw = report?.gridWidth ?? GRID_W;
    const gh = report?.gridHeight ?? GRID_H;
    const tw = canvas.width / gw;
    const th = canvas.height / gh;
    ctx.fillStyle = '#fff';
    for (let y = 0; y < gh; y += 1) {
      for (let x = 0; x < gw; x += 1) {
        const value = win.peakHeatmap[y * gw + x];
        if (value < 8) continue;
        const size = Math.max(1.5, Math.min(tw, th) * (0.12 + 0.3 * (value / 255)));
        ctx.fillRect((x + 0.5) * tw - size / 2, (y + 0.5) * th - size / 2, size, size);
      }
    }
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
  const dropHandlers = {
    onDragOver: (event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      setDragging(true);
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop,
  };

  return (
    <div className="audit" data-testid="auditor-workspace" data-dragging={dragging} {...dropHandlers}>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPTED_VIDEO}
        className="visually-hidden"
        data-testid="file-input"
        aria-label="Choose a video file"
        tabIndex={-1}
        onChange={onPick}
      />

      {!loaded ? (
        <section
          className="stage"
          data-testid="dropzone"
          onPointerMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            if (rect.width > 0) fieldRef.current?.setPointer((event.clientX - rect.left) / rect.width);
          }}
        >
          <canvas ref={figureRef} className="stage__field" aria-hidden="true" />
          <div className="intro">
            <h1 className="intro__line">
              Check a video
              <br />
              for flashing.
            </h1>
            <button type="button" className="button button--solid" onClick={() => inputRef.current?.click()}>
              Choose a video
            </button>
            <p className="intro__note" data-testid="privacy-note">
              Or drop one anywhere. It never leaves this device.
            </p>
          </div>
        </section>
      ) : (
        <div className="audit__body">
          <div className="preview" style={{ aspectRatio: String(aspect) }}>
            <video ref={previewRef} className="preview__video" src={loaded.url} controls playsInline preload="metadata" />
            <canvas ref={heatRef} className="preview__heat" width={960} height={Math.round(960 / aspect)} aria-hidden="true" />
          </div>

          <div className="result">
            {kpis ? (
              <div data-testid="kpis">
                <p className="verdict" data-testid="verdict" data-tone={kpis.verdictTone}>
                  {kpis.verdict.toLowerCase().replace(' · ', ', ')}
                </p>
                <dl className="facts">
                  <div>
                    <dt>{kpis.windows}</dt>
                    <dd>{kpis.windows === 1 ? 'unsafe stretch' : 'unsafe stretches'}</dd>
                  </div>
                  <div>
                    <dt>{kpis.peakFlashesPerSec.toFixed(0)}/s</dt>
                    <dd>fastest flashing</dd>
                  </div>
                  <div>
                    <dt>{formatPercent(kpis.maxAreaPct, 0)}</dt>
                    <dd>of the picture, at most</dd>
                  </div>
                  <div>
                    <dt>{formatSeconds(kpis.scannedSec)}</dt>
                    <dd>checked</dd>
                  </div>
                </dl>
              </div>
            ) : (
              <p className="result__wait">{scanning ? `Checking, ${Math.round(fraction * 100)}%` : 'Not checked yet.'}</p>
            )}

            {report && report.windows.length > 0 ? (
              <ol className="windows" data-testid="window-list">
                {report.windows.map((w, i) => (
                  <li key={`${w.startSec}-${i}`}>
                    <button type="button" className="window" aria-pressed={selected === i} onClick={() => selectWindow(i)}>
                      <span>
                        {formatTimecode(w.startSec)}–{formatTimecode(w.endSec)}
                      </span>
                      <span>{w.peakFlashesPerSec}/s</span>
                      <span>{w.maxAreaPct.toFixed(0)}%</span>
                      <span className="window__kind">{hazardKindLabel(w.hazardKind).toLowerCase()}</span>
                    </button>
                  </li>
                ))}
              </ol>
            ) : null}
          </div>

          {bins.length > 0 || scanning ? (
            <section className="audit__timeline" aria-label="Brightness and flash rate over time">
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
        </div>
      )}

      {error ? (
        <p className="audit__error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="deck" aria-label="Check settings">
        <div className="group">
          {loaded ? (
            <span className="deck__file" title={loaded.file.name}>
              {loaded.file.name} <i>{formatBytes(loaded.file.size)}</i>
            </span>
          ) : null}
          {loaded ? (
            <button type="button" className="key" onClick={() => inputRef.current?.click()}>
              change
            </button>
          ) : null}
        </div>

        <div className="group">
          <Toggle
            pressed={preset === 'strict'}
            testId="audit-preset"
            title="Flag more than 2 flashes a second instead of 3"
            onChange={(strict) => setPreset(strict ? 'strict' : 'standard')}
          >
            strict
          </Toggle>
          <Segmented<SampleFps>
            label="Frames checked per second"
            testId="audit-fps"
            value={sampleFps}
            options={[
              { value: 24, label: '24' },
              { value: 30, label: '30' },
              { value: 60, label: '60 fps' },
            ]}
            onChange={setSampleFps}
          />
        </div>

        <div className="group">
          {report && selected !== null ? (
            <Toggle pressed={showHeatmap} title="Mark where the selected stretch flashes" onChange={setShowHeatmap}>
              map
            </Toggle>
          ) : null}
          {report ? (
            <>
              <button
                type="button"
                className="key"
                data-testid="export-json"
                onClick={() => downloadText(reportToJson(report), exportFileName(report.fileName, 'json'), 'application/json')}
              >
                save json
              </button>
              <button
                type="button"
                className="key"
                data-testid="export-html"
                onClick={() => downloadText(reportToHtml(report), exportFileName(report.fileName, 'html'), 'text/html')}
              >
                save report
              </button>
            </>
          ) : null}
          {scanning ? (
            <button type="button" className="button" data-testid="cancel-scan" onClick={cancelScan}>
              Stop
            </button>
          ) : (
            <button type="button" className="button button--solid" data-testid="start-scan" disabled={!loaded} onClick={() => void startScan()}>
              {report ? 'Check again' : 'Check video'}
            </button>
          )}
        </div>

        <div
          className="progress"
          role="progressbar"
          aria-label="Check progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(fraction * 100)}
          hidden={!scanning}
        >
          <span style={{ width: `${(fraction * 100).toFixed(1)}%` }} />
        </div>
      </div>

      {loaded ? <video ref={scanRef} className="scan-video" src={loaded.url} muted playsInline preload="auto" aria-hidden="true" /> : null}
    </div>
  );
}
