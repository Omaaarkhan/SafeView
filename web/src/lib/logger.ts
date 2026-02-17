export type LogLevel = "info" | "warn" | "error";

export type LogContext = {
  message: string;
  route?: string;
  jobId?: string;
  sessionId?: string;
  stage?: string;
  latencyMs?: number;
  errorCode?: string;
  [key: string]: unknown;
};

function emit(level: LogLevel, context: LogContext): void {
  const payload = {
    level,
    timestamp: new Date().toISOString(),
    ...context,
  };

  if (level === "error") {
    console.error(JSON.stringify(payload));
    return;
  }

  if (level === "warn") {
    console.warn(JSON.stringify(payload));
    return;
  }

  console.info(JSON.stringify(payload));
}

export function logInfo(context: LogContext): void {
  emit("info", context);
}

export function logWarn(context: LogContext): void {
  emit("warn", context);
}

export function logError(context: LogContext): void {
  emit("error", context);
}
