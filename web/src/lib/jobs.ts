import { createHash, randomUUID } from "node:crypto";
import {
  getDetectorConfigKey,
  getFeedbackKeyPrefix,
  getIdempotencyKeyPrefix,
  getJobIndexKey,
  getJobKeyPrefix,
  getJobTTLSeconds,
  getQueueKey,
} from "@/lib/env";
import { incrementMetric, observeQueueDepth } from "@/lib/metrics";
import { getRedis } from "@/lib/redis";
import {
  DetectorConfig,
  FeedbackLabel,
  FlashEvent,
  GraphPoint,
  JobConfig,
  JobRecord,
  JobStatus,
  JobSummary,
} from "@/lib/types";

const DEFAULT_DETECTOR_CONFIG: DetectorConfig = {
  luminanceDeltaThreshold: 0.11,
  redDeltaThreshold: 0.18,
  minCoverageThreshold: 0.01,
  eventMergeGapSeconds: 1,
  confidenceThreshold: 0.55,
};

const VALID_STATUSES: JobStatus[] = [
  "uploaded",
  "queued",
  "processing",
  "completed",
  "failed",
  "dead_letter",
];

const VALID_STAGES = new Set([
  "uploaded",
  "queued",
  "detecting",
  "rendering",
  "reporting",
  "done",
  "failed",
  "dead_letter",
]);

type CreateJobInput = {
  sessionId: string;
  sourceObjectKey: string;
  sourceFilename: string;
  sourceMimeType: string;
  sourceSizeBytes: number;
  warningLeadSeconds: number;
};

export type CreateJobResult = {
  job: JobRecord;
  isDuplicate: boolean;
};

function jobKey(jobId: string): string {
  return `${getJobKeyPrefix()}${jobId}`;
}

function idempotencyKeyKey(idempotencyKey: string): string {
  return `${getIdempotencyKeyPrefix()}${idempotencyKey}`;
}

function feedbackKey(jobId: string): string {
  return `${getFeedbackKeyPrefix()}${jobId}`;
}

function nowISO(): string {
  return new Date().toISOString();
}

function toNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function toStringOrNull(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseJSONField<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || value.trim().length === 0) {
    return fallback;
  }

  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function parseStatus(value: unknown): JobStatus {
  if (typeof value === "string" && VALID_STATUSES.includes(value as JobStatus)) {
    return value as JobStatus;
  }
  return "queued";
}

function parseStage(value: unknown): JobRecord["stage"] {
  if (typeof value === "string" && VALID_STAGES.has(value)) {
    return value as JobRecord["stage"];
  }
  return "queued";
}

function parseWarningLeadSeconds(value: unknown): number {
  return Math.max(1, Math.min(10, Math.floor(toNumber(value, 3))));
}

function parseDetectorConfig(value: unknown): DetectorConfig {
  const parsed = parseJSONField<Partial<DetectorConfig>>(value, {});

  return {
    luminanceDeltaThreshold: Number.isFinite(parsed.luminanceDeltaThreshold)
      ? Math.max(0.01, Math.min(parsed.luminanceDeltaThreshold ?? 0.11, 1))
      : DEFAULT_DETECTOR_CONFIG.luminanceDeltaThreshold,
    redDeltaThreshold: Number.isFinite(parsed.redDeltaThreshold)
      ? Math.max(0.01, Math.min(parsed.redDeltaThreshold ?? 0.18, 2))
      : DEFAULT_DETECTOR_CONFIG.redDeltaThreshold,
    minCoverageThreshold: Number.isFinite(parsed.minCoverageThreshold)
      ? Math.max(0.0001, Math.min(parsed.minCoverageThreshold ?? 0.01, 1))
      : DEFAULT_DETECTOR_CONFIG.minCoverageThreshold,
    eventMergeGapSeconds: Number.isFinite(parsed.eventMergeGapSeconds)
      ? Math.max(0, Math.min(parsed.eventMergeGapSeconds ?? 1, 10))
      : DEFAULT_DETECTOR_CONFIG.eventMergeGapSeconds,
    confidenceThreshold: Number.isFinite(parsed.confidenceThreshold)
      ? Math.max(0, Math.min(parsed.confidenceThreshold ?? 0.55, 1))
      : DEFAULT_DETECTOR_CONFIG.confidenceThreshold,
  };
}

function parseJobRecord(raw: Record<string, unknown>): JobRecord {
  const warningLeadSeconds = parseWarningLeadSeconds(raw.warningLeadSeconds);

  return {
    id: String(raw.id),
    sessionId: String(raw.sessionId ?? ""),
    sourceObjectKey: String(raw.sourceObjectKey ?? ""),
    sourceFilename: String(raw.sourceFilename ?? "upload.mp4"),
    sourceMimeType: String(raw.sourceMimeType ?? "video/mp4"),
    sourceSizeBytes: Math.max(0, Math.floor(toNumber(raw.sourceSizeBytes, 0))),
    status: parseStatus(raw.status),
    stage: parseStage(raw.stage),
    progressPct: Math.max(0, Math.min(100, Math.floor(toNumber(raw.progressPct, 0)))),
    createdAt: String(raw.createdAt ?? nowISO()),
    updatedAt: String(raw.updatedAt ?? nowISO()),
    config: {
      warningLeadSeconds,
      maskMode: "dynamic_blackout",
      detector: parseDetectorConfig(raw.detectorConfig),
    },
    events: parseJSONField<FlashEvent[]>(raw.events, []),
    summary: parseJSONField<JobSummary | null>(raw.summary, null),
    graph: parseJSONField<GraphPoint[]>(raw.graph, []),
    artifacts: {
      safeVideoObjectKey: toStringOrNull(raw.safeVideoObjectKey),
      reportPdfObjectKey: toStringOrNull(raw.reportPdfObjectKey),
      graphJsonObjectKey: toStringOrNull(raw.graphJsonObjectKey),
    },
    retryCount: Math.max(0, Math.floor(toNumber(raw.retryCount, 0))),
    idempotencyKey: String(raw.idempotencyKey ?? ""),
    lastErrorCode: toStringOrNull(raw.lastErrorCode),
    lastAttemptAt: toStringOrNull(raw.lastAttemptAt),
    error: toStringOrNull(raw.error),
  };
}

function buildIdempotencyKey(input: {
  sourceObjectKey: string;
  warningLeadSeconds: number;
  sourceSizeBytes: number;
}): string {
  const digest = createHash("sha256");
  digest.update(input.sourceObjectKey);
  digest.update(":");
  digest.update(String(input.warningLeadSeconds));
  digest.update(":");
  digest.update(String(input.sourceSizeBytes));
  return digest.digest("hex");
}

async function loadGlobalDetectorConfig(): Promise<DetectorConfig> {
  const redis = getRedis();
  const raw = await redis.get<string | null>(getDetectorConfigKey());
  if (!raw) {
    return { ...DEFAULT_DETECTOR_CONFIG };
  }

  return parseDetectorConfig(raw);
}

function serializeConfig(config: JobConfig): string {
  return JSON.stringify(config.detector);
}

export async function createOrGetQueuedJob(input: CreateJobInput): Promise<CreateJobResult> {
  const warningLeadSeconds = parseWarningLeadSeconds(input.warningLeadSeconds);
  const idempotencyKey = buildIdempotencyKey({
    sourceObjectKey: input.sourceObjectKey,
    warningLeadSeconds,
    sourceSizeBytes: input.sourceSizeBytes,
  });

  const redis = getRedis();
  const idemKey = idempotencyKeyKey(idempotencyKey);

  const existingId = await redis.get<string | null>(idemKey);
  if (existingId) {
    const existingJob = await getJobById(existingId);
    if (existingJob) {
      return {
        job: existingJob,
        isDuplicate: true,
      };
    }
  }

  const id = randomUUID();
  const timestamp = nowISO();
  const detector = await loadGlobalDetectorConfig();

  const job: JobRecord = {
    id,
    sessionId: input.sessionId,
    sourceObjectKey: input.sourceObjectKey,
    sourceFilename: input.sourceFilename,
    sourceMimeType: input.sourceMimeType,
    sourceSizeBytes: input.sourceSizeBytes,
    status: "queued",
    stage: "queued",
    progressPct: 5,
    createdAt: timestamp,
    updatedAt: timestamp,
    config: {
      warningLeadSeconds,
      maskMode: "dynamic_blackout",
      detector,
    },
    events: [],
    summary: null,
    graph: [],
    artifacts: {
      safeVideoObjectKey: null,
      reportPdfObjectKey: null,
      graphJsonObjectKey: null,
    },
    retryCount: 0,
    idempotencyKey,
    lastErrorCode: null,
    lastAttemptAt: null,
    error: null,
  };

  const isKeySet = await redis.set(idemKey, id, {
    nx: true,
    ex: getJobTTLSeconds(),
  });

  if (!isKeySet) {
    const duplicateId = await redis.get<string | null>(idemKey);
    if (duplicateId) {
      const duplicateJob = await getJobById(duplicateId);
      if (duplicateJob) {
        return {
          job: duplicateJob,
          isDuplicate: true,
        };
      }
    }
  }

  const key = jobKey(id);

  await redis.hset(key, {
    id,
    sessionId: input.sessionId,
    sourceObjectKey: input.sourceObjectKey,
    sourceFilename: input.sourceFilename,
    sourceMimeType: input.sourceMimeType,
    sourceSizeBytes: input.sourceSizeBytes.toString(),
    status: job.status,
    stage: job.stage,
    progressPct: String(job.progressPct),
    createdAt: timestamp,
    updatedAt: timestamp,
    warningLeadSeconds: String(job.config.warningLeadSeconds),
    maskMode: job.config.maskMode,
    detectorConfig: serializeConfig(job.config),
    events: "[]",
    graph: "[]",
    summary: "",
    safeVideoObjectKey: "",
    reportPdfObjectKey: "",
    graphJsonObjectKey: "",
    retryCount: "0",
    idempotencyKey,
    lastErrorCode: "",
    lastAttemptAt: "",
    error: "",
  });

  await redis.expire(key, getJobTTLSeconds());
  await redis.sadd(getJobIndexKey(), id);
  await redis.rpush(getQueueKey(), id);

  await incrementMetric("jobsQueued", 1);
  await observeQueueDepth();

  return {
    job,
    isDuplicate: false,
  };
}

export async function getJobById(jobId: string): Promise<JobRecord | null> {
  const redis = getRedis();
  const raw = await redis.hgetall<Record<string, unknown>>(jobKey(jobId));

  if (!raw || !raw.id) {
    return null;
  }

  return parseJobRecord(raw);
}

export async function isSessionOwner(jobId: string, sessionId: string): Promise<boolean> {
  const job = await getJobById(jobId);
  if (!job) {
    return false;
  }
  return job.sessionId === sessionId;
}

export async function appendFeedback(input: {
  jobId: string;
  sessionId: string;
  eventId: string;
  label: FeedbackLabel;
  note: string | null;
}): Promise<void> {
  const redis = getRedis();
  const payload = {
    jobId: input.jobId,
    sessionId: input.sessionId,
    eventId: input.eventId,
    label: input.label,
    note: input.note,
    createdAt: nowISO(),
  };

  await redis.rpush(feedbackKey(input.jobId), JSON.stringify(payload));
  await redis.expire(feedbackKey(input.jobId), getJobTTLSeconds());
  await incrementMetric("feedbackSubmitted", 1);
}
