"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { FlashTimeline } from "@/components/FlashTimeline";
import { FlashEvent, GraphPoint, JobSummary } from "@/lib/types";

type JobStatusPayload = {
  id: string;
  status: "queued" | "processing" | "completed" | "failed" | "dead_letter";
  stage: string;
  progressPct: number;
  error: string | null;
};

type JobResultsPayload = {
  id: string;
  summary: JobSummary;
  events: FlashEvent[];
  graph: GraphPoint[];
  safeVideoUrl: string;
  reportPdfUrl: string;
};

type UploadInitPayload = {
  uploadUrl: string;
  objectKey: string;
  requiredHeaders: Record<string, string>;
};

type ThemeMode = "light" | "dark";

const MAX_POLL_MS = 30 * 60 * 1000;

function formatMs(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60)
    .toString()
    .padStart(2, "0");
  const seconds = (total % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function stageLabel(stage: string): string {
  switch (stage) {
    case "uploaded":
      return "Uploaded";
    case "queued":
      return "Queued";
    case "detecting":
      return "Detecting Hazards";
    case "rendering":
      return "Rendering Safe Video";
    case "reporting":
      return "Building PDF + Graph";
    case "done":
      return "Completed";
    case "dead_letter":
      return "Moved to Dead Letter";
    default:
      return stage;
  }
}

function isTerminal(status: JobStatusPayload["status"]): boolean {
  return status === "completed" || status === "failed" || status === "dead_letter";
}

export function SafeViewApp() {
  const [file, setFile] = useState<File | null>(null);
  const [warningLeadSeconds, setWarningLeadSeconds] = useState<number>(3);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [job, setJob] = useState<JobStatusPayload | null>(null);
  const [results, setResults] = useState<JobResultsPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeMs, setActiveMs] = useState<number>(0);
  const [uploadStatus, setUploadStatus] = useState<string>("");
  const [theme, setTheme] = useState<ThemeMode>("light");

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pollStartedAtRef = useRef<number | null>(null);

  const orderedEvents = useMemo(() => {
    if (!results) {
      return [];
    }
    return [...results.events].sort((a, b) => a.startMs - b.startMs);
  }, [results]);

  useEffect(() => {
    void fetch("/api/v1/session", { cache: "no-store" }).catch(() => undefined);
  }, []);

  useEffect(() => {
    const savedTheme = window.localStorage.getItem("safeview-theme");
    if (savedTheme === "dark" || savedTheme === "light") {
      setTheme(savedTheme);
      return;
    }

    if (window.matchMedia("(prefers-color-scheme: dark)").matches) {
      setTheme("dark");
    }
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    document.body.setAttribute("data-theme", theme);
    window.localStorage.setItem("safeview-theme", theme);
  }, [theme]);

  useEffect(() => {
    if (!job?.id || isTerminal(job.status)) {
      return;
    }

    const timer = setInterval(async () => {
      if (pollStartedAtRef.current && Date.now() - pollStartedAtRef.current > MAX_POLL_MS) {
        setError("Polling timed out after 30 minutes. Please refresh and check job status.");
        return;
      }

      const response = await fetch(`/api/v1/jobs/${job.id}`, { cache: "no-store" });
      if (!response.ok) {
        return;
      }
      const payload = (await response.json()) as JobStatusPayload;
      setJob(payload);

      if (payload.status === "completed") {
        const resultResponse = await fetch(`/api/v1/jobs/${job.id}/results`, {
          cache: "no-store",
        });
        if (resultResponse.ok) {
          const resultPayload = (await resultResponse.json()) as JobResultsPayload;
          setResults(resultPayload);
          setError(null);
        }
      }

      if ((payload.status === "failed" || payload.status === "dead_letter") && payload.error) {
        setError(payload.error);
      }
    }, 5000);

    return () => clearInterval(timer);
  }, [job?.id, job?.status]);

  const startProcessing = async () => {
    if (!file) {
      setError("Choose a video file first.");
      return;
    }

    setSubmitting(true);
    setError(null);
    setResults(null);
    setUploadStatus("Preparing upload...");

    try {
      const initResponse = await fetch("/api/v1/uploads/init", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          filename: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
        }),
      });

      const initPayload = (await initResponse.json()) as
        | UploadInitPayload
        | { error: string };

      if (!initResponse.ok || "error" in initPayload) {
        throw new Error(
          "error" in initPayload
            ? initPayload.error
            : "Failed to initialize upload",
        );
      }

      setUploadStatus("Uploading to storage...");
      const uploadResponse = await fetch(initPayload.uploadUrl, {
        method: "PUT",
        headers: initPayload.requiredHeaders,
        body: file,
      });

      if (!uploadResponse.ok) {
        throw new Error(`Storage upload failed with status ${uploadResponse.status}`);
      }

      setUploadStatus("Queueing analysis...");
      const enqueueResponse = await fetch("/api/v1/jobs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sourceObjectKey: initPayload.objectKey,
          sourceFilename: file.name,
          sourceMimeType: file.type,
          sourceSizeBytes: file.size,
          warningLeadSeconds,
        }),
      });

      const enqueuePayload = (await enqueueResponse.json()) as
        | {
            jobId: string;
            status: JobStatusPayload["status"];
            stage: string;
            progressPct: number;
          }
        | { error: string };

      if (!enqueueResponse.ok || "error" in enqueuePayload) {
        throw new Error(
          "error" in enqueuePayload
            ? enqueuePayload.error
            : "Unable to enqueue processing job.",
        );
      }

      pollStartedAtRef.current = Date.now();
      setJob({
        id: enqueuePayload.jobId,
        status: enqueuePayload.status,
        stage: enqueuePayload.stage,
        progressPct: enqueuePayload.progressPct,
        error: null,
      });
      setUploadStatus("");
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Unknown upload error",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="safeview-shell">
      <section className="hero-grid">
        <div className="headline-block">
          <div className="headline-topbar">
            <p className="eyebrow">SafeView / Flash Hazard Remediator</p>
            <button
              type="button"
              className="theme-toggle"
              onClick={() => {
                setTheme((current) => (current === "dark" ? "light" : "dark"));
              }}
              aria-label="Toggle light and dark mode"
            >
              {theme === "dark" ? "Light Mode" : "Dark Mode"}
            </button>
          </div>
          <h1>Make Flash-Heavy Video Safer Without Losing Narrative Flow.</h1>
          <p className="lead-copy">
            Upload a source file, detect hazardous flash intervals, auto-mask risk
            regions, and export a clean MP4 plus a forensic PDF report.
          </p>
        </div>

        <div className="upload-card">
          <label className="field-label" htmlFor="file-input">
            Source video (MP4, MOV, WEBM, MKV)
          </label>
          <input
            id="file-input"
            className="file-input"
            type="file"
            accept="video/mp4,video/quicktime,video/webm,video/x-matroska"
            onChange={(event) => {
              setFile(event.target.files?.[0] ?? null);
            }}
          />

          <div className="slider-wrap">
            <label className="field-label" htmlFor="warning-slider">
              Warning countdown lead time: {warningLeadSeconds}s
            </label>
            <input
              id="warning-slider"
              type="range"
              min={1}
              max={10}
              value={warningLeadSeconds}
              onChange={(event) => {
                setWarningLeadSeconds(Number(event.target.value));
              }}
            />
          </div>

          <button
            className="launch-button"
            onClick={startProcessing}
            disabled={!file || submitting}
            type="button"
          >
            {submitting ? "Queueing Analysis..." : "Analyze + Render Safe Version"}
          </button>

          <p className="micro-note">
            v1 limits: up to 500MB and 10 minutes. Artifacts are retained for 24h.
          </p>
          {uploadStatus ? <p className="micro-note">{uploadStatus}</p> : null}
        </div>
      </section>

      <section className="status-band">
        <div>
          <h2>Processing Status</h2>
          <p>{job ? stageLabel(job.stage) : "Waiting for upload"}</p>
        </div>
        <div className="meter-wrap" aria-live="polite">
          <div
            className="meter-fill"
            style={{ width: `${job?.progressPct ?? 0}%` }}
          />
        </div>
        <strong>{job?.progressPct ?? 0}%</strong>
      </section>

      {error ? <p className="error-banner">{error}</p> : null}

      {results ? (
        <section className="results-grid">
          <article className="player-card">
            <header>
              <h2>Remediated Video</h2>
              <p>
                Countdown appears before each event; hazardous regions are blacked
                out during active intervals.
              </p>
            </header>
            <video
              ref={videoRef}
              controls
              src={results.safeVideoUrl}
              className="safe-video"
              onTimeUpdate={(event) => {
                setActiveMs(Math.floor(event.currentTarget.currentTime * 1000));
              }}
            />
            <a className="pdf-link" href={results.reportPdfUrl} target="_blank">
              Download Flash Report (PDF)
            </a>
          </article>

          <article className="summary-card">
            <h2>Outcome</h2>
            <p>
              Verdict:
              <strong> {results.summary.complianceVerdict.toUpperCase()}</strong>
            </p>
            <p>Total events: {results.summary.totalEvents}</p>
            <p>Total hazard time: {formatMs(results.summary.totalHazardMs)}</p>
            <p>Max severity: {results.summary.maxSeverity.toFixed(3)}</p>
          </article>

          <FlashTimeline
            points={results.graph}
            events={orderedEvents}
            durationMs={
              Math.max(
                1000,
                ...results.graph.map((point) => point.tMs),
                ...orderedEvents.map((event) => event.endMs),
              )
            }
            activeMs={activeMs}
            onSeek={(targetMs) => {
              setActiveMs(targetMs);
              if (videoRef.current) {
                videoRef.current.currentTime = targetMs / 1000;
              }
            }}
          />

          <article className="event-table-card">
            <h3>Event Breakdown</h3>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Start</th>
                    <th>End</th>
                    <th>Type</th>
                    <th>Severity</th>
                    <th>Confidence</th>
                    <th>Coverage</th>
                  </tr>
                </thead>
                <tbody>
                  {orderedEvents.length === 0 ? (
                    <tr>
                      <td colSpan={7}>No hazardous events detected.</td>
                    </tr>
                  ) : (
                    orderedEvents.map((event, index) => (
                      <tr key={event.id}>
                        <td>{index + 1}</td>
                        <td>{formatMs(event.startMs)}</td>
                        <td>{formatMs(event.endMs)}</td>
                        <td>{event.type}</td>
                        <td>{event.severity.toFixed(3)}</td>
                        <td>{event.confidence.toFixed(3)}</td>
                        <td>{event.coveragePct.toFixed(1)}%</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </article>
        </section>
      ) : null}
    </main>
  );
}
