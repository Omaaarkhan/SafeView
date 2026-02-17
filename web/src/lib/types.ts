export type JobStatus =
  | "uploaded"
  | "queued"
  | "processing"
  | "completed"
  | "failed"
  | "dead_letter";

export type JobStage =
  | "uploaded"
  | "queued"
  | "detecting"
  | "rendering"
  | "reporting"
  | "done"
  | "failed"
  | "dead_letter";

export type FlashType = "general" | "red";

export type ArtifactKind = "safe_video" | "pdf" | "graph_json";

export interface RegionBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FlashEvent {
  id: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  type: FlashType;
  severity: number;
  confidence: number;
  coveragePct: number;
  region: RegionBox;
}

export interface JobSummary {
  totalEvents: number;
  totalHazardMs: number;
  maxSeverity: number;
  complianceVerdict: "pass" | "fail";
}

export interface GraphPoint {
  tMs: number;
  severity: number;
  confidence: number;
  activeEventId: string | null;
}

export interface DetectorConfig {
  luminanceDeltaThreshold: number;
  redDeltaThreshold: number;
  minCoverageThreshold: number;
  eventMergeGapSeconds: number;
  confidenceThreshold: number;
}

export interface JobArtifacts {
  safeVideoObjectKey: string | null;
  reportPdfObjectKey: string | null;
  graphJsonObjectKey: string | null;
}

export interface JobConfig {
  warningLeadSeconds: number;
  maskMode: "dynamic_blackout";
  detector: DetectorConfig;
}

export interface JobRecord {
  id: string;
  sessionId: string;
  sourceObjectKey: string;
  sourceFilename: string;
  sourceMimeType: string;
  sourceSizeBytes: number;
  status: JobStatus;
  stage: JobStage;
  progressPct: number;
  createdAt: string;
  updatedAt: string;
  config: JobConfig;
  events: FlashEvent[];
  summary: JobSummary | null;
  graph: GraphPoint[];
  artifacts: JobArtifacts;
  retryCount: number;
  idempotencyKey: string;
  lastErrorCode: string | null;
  lastAttemptAt: string | null;
  error: string | null;
}

export type FeedbackLabel = "false_positive" | "false_negative" | "correct";

export interface JobFeedback {
  jobId: string;
  eventId: string;
  sessionId: string;
  label: FeedbackLabel;
  note: string | null;
  createdAt: string;
}

export interface JobManifest {
  id: string;
  sourceFilename: string;
  sourceMimeType: string;
  sourceSizeBytes: number;
  sourcePath: string;
  status: JobStatus;
  stage: JobStage;
  progressPct: number;
  createdAt: string;
  updatedAt: string;
  config: JobConfig;
  events: FlashEvent[];
  summary: JobSummary | null;
  graph: GraphPoint[];
  artifacts: {
    safeVideoPath: string | null;
    reportPdfPath: string | null;
    graphJsonPath: string | null;
  };
  error: string | null;
}
