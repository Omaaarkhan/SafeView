function readEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }

  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    return fallback;
  }

  return Math.max(min, Math.min(max, parsed));
}

export function getStorageEnv() {
  return {
    endpoint: readEnv("R2_ENDPOINT"),
    accessKeyId: readEnv("R2_ACCESS_KEY_ID"),
    secretAccessKey: readEnv("R2_SECRET_ACCESS_KEY"),
    bucket: readEnv("R2_BUCKET"),
  };
}

export function getRedisEnv() {
  return {
    url: process.env.UPSTASH_REDIS_REST_URL ?? "",
    token: process.env.UPSTASH_REDIS_REST_TOKEN ?? "",
  };
}

export function getRedisTcpUrl(): string {
  return process.env.REDIS_URL ?? "";
}

export function getWorkerKickConfig() {
  return {
    url: process.env.WORKER_KICK_URL ?? "",
    token: process.env.WORKER_KICK_TOKEN ?? "",
  };
}

export function getWorkerCleanupConfig() {
  const direct = process.env.WORKER_CLEANUP_URL;
  if (direct) {
    return {
      url: direct,
      token: process.env.WORKER_KICK_TOKEN ?? "",
    };
  }

  const kick = getWorkerKickConfig().url;
  if (!kick) {
    return {
      url: "",
      token: process.env.WORKER_KICK_TOKEN ?? "",
    };
  }

  return {
    url: kick.replace(/\/worker\/kick$/, "/worker/cleanup"),
    token: process.env.WORKER_KICK_TOKEN ?? "",
  };
}

export function getUploadUrlTTLSeconds(): number {
  return readIntEnv("UPLOAD_URL_TTL_SECONDS", 900, 60, 3600);
}

export function getDownloadUrlTTLSeconds(): number {
  return readIntEnv("DOWNLOAD_URL_TTL_SECONDS", 600, 60, 3600);
}

export function getJobTTLSeconds(): number {
  return readIntEnv("JOB_TTL_SECONDS", 24 * 60 * 60, 3600, 30 * 24 * 60 * 60);
}

export function getSessionSigningSecret(): string {
  return process.env.SESSION_SIGNING_SECRET ?? "safeview-local-session-secret";
}

export function getSessionCookieMaxAgeSeconds(): number {
  return 7 * 24 * 60 * 60;
}

export function getRateLimitWindowSeconds(): number {
  return readIntEnv("RATE_LIMIT_WINDOW_SECONDS", 60, 10, 3600);
}

export function getRateLimitMaxUploadInit(): number {
  return readIntEnv("RATE_LIMIT_MAX_UPLOAD_INIT", 10, 1, 1000);
}

export function getRateLimitMaxCreateJob(): number {
  return readIntEnv("RATE_LIMIT_MAX_CREATE_JOB", 5, 1, 1000);
}

export function getRateLimitMaxPoll(): number {
  return readIntEnv("RATE_LIMIT_MAX_POLL", 120, 1, 5000);
}

export function getMaxJobRetries(): number {
  return readIntEnv("MAX_JOB_RETRIES", 2, 0, 10);
}

export function getRetryDelaySecondsBase(): number {
  return readIntEnv("RETRY_DELAY_SECONDS_BASE", 30, 5, 3600);
}

export function getStuckJobMinutes(): number {
  return readIntEnv("STUCK_JOB_MINUTES", 45, 5, 24 * 60);
}

export function getQueueKey(): string {
  return process.env.JOB_QUEUE_KEY ?? "safeview:queue:jobs";
}

export function getDelayedQueueKey(): string {
  return process.env.JOB_DELAYED_QUEUE_KEY ?? "safeview:queue:delayed";
}

export function getDeadQueueKey(): string {
  return process.env.JOB_DEAD_QUEUE_KEY ?? "safeview:queue:dead";
}

export function getJobKeyPrefix(): string {
  return process.env.JOB_KEY_PREFIX ?? "safeview:job:";
}

export function getJobIndexKey(): string {
  return process.env.JOB_INDEX_KEY ?? "safeview:jobs:all";
}

export function getProcessingIndexKey(): string {
  return process.env.JOB_PROCESSING_INDEX_KEY ?? "safeview:jobs:processing";
}

export function getIdempotencyKeyPrefix(): string {
  return process.env.JOB_IDEMPOTENCY_KEY_PREFIX ?? "safeview:idem:";
}

export function getJobLockPrefix(): string {
  return process.env.JOB_LOCK_PREFIX ?? "safeview:lock:job:";
}

export function getFeedbackKeyPrefix(): string {
  return process.env.FEEDBACK_KEY_PREFIX ?? "safeview:feedback:";
}

export function getDetectorConfigKey(): string {
  return process.env.DETECTOR_CONFIG_KEY ?? "safeview:config:detector:v1";
}

export function getMetricsHashKey(): string {
  return process.env.METRICS_HASH_KEY ?? "safeview:metrics:counters";
}

export function getMetricsAdminToken(): string {
  return process.env.METRICS_ADMIN_TOKEN ?? "";
}

export function getStorageCleanupQueueKey(): string {
  return process.env.STORAGE_CLEANUP_QUEUE_KEY ?? "safeview:cleanup:storage";
}
