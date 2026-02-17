import { NextRequest, NextResponse } from "next/server";
import { getRateLimitMaxCreateJob, getWorkerKickConfig } from "@/lib/env";
import { getClientIp } from "@/lib/http";
import { createOrGetQueuedJob } from "@/lib/jobs";
import { logError, logInfo, logWarn } from "@/lib/logger";
import { incrementMetric, observeQueueDepth } from "@/lib/metrics";
import { consumeTokenBucket } from "@/lib/rate-limit";
import { attachSessionCookie, getOrCreateSessionId } from "@/lib/session";

export const runtime = "nodejs";

const MAX_SIZE_BYTES = 500 * 1024 * 1024;
const ACCEPTED_MIME_TYPES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-matroska",
]);

type CreateJobRequest = {
  sourceObjectKey?: string;
  sourceFilename?: string;
  sourceMimeType?: string;
  sourceSizeBytes?: number;
  warningLeadSeconds?: number;
};

function normalizeWarningLead(value: unknown): number {
  if (typeof value !== "number" || Number.isNaN(value) || !Number.isFinite(value)) {
    return 3;
  }
  return Math.max(1, Math.min(10, Math.floor(value)));
}

async function notifyWorker(jobId: string): Promise<boolean> {
  const config = getWorkerKickConfig();
  if (!config.url) {
    return false;
  }

  try {
    const response = await fetch(config.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(config.token
          ? {
              Authorization: `Bearer ${config.token}`,
            }
          : {}),
      },
      body: JSON.stringify({
        reason: "job_enqueued",
        jobId,
      }),
      cache: "no-store",
    });

    return response.ok;
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const startedAt = Date.now();
  const { sessionId, isNew } = getOrCreateSessionId(request);

  try {
    const clientIp = getClientIp(request);
    const rateLimit = await consumeTokenBucket({
      scope: `${sessionId}:${clientIp}:job_create`,
      maxTokens: getRateLimitMaxCreateJob(),
    });

    if (!rateLimit.allowed) {
      await incrementMetric("rateLimitDeniedCreateJob", 1);
      const response = NextResponse.json(
        {
          error: "Rate limit exceeded for job creation",
          retryAfterSeconds: rateLimit.retryAfterSeconds,
        },
        { status: 429 },
      );
      if (isNew) {
        attachSessionCookie(response, sessionId);
      }
      return response;
    }

    const body = (await request.json()) as CreateJobRequest;

    const sourceObjectKey = body.sourceObjectKey?.trim() ?? "";
    const sourceFilename = body.sourceFilename?.trim() ?? "upload.mp4";
    const sourceMimeType = body.sourceMimeType?.trim() ?? "";
    const sourceSizeBytes =
      typeof body.sourceSizeBytes === "number" ? body.sourceSizeBytes : NaN;

    if (!sourceObjectKey.startsWith("uploads/")) {
      const response = NextResponse.json(
        { error: "sourceObjectKey must start with uploads/" },
        { status: 400 },
      );
      if (isNew) {
        attachSessionCookie(response, sessionId);
      }
      return response;
    }

    if (!ACCEPTED_MIME_TYPES.has(sourceMimeType)) {
      const response = NextResponse.json(
        { error: `Unsupported MIME type: ${sourceMimeType || "unknown"}` },
        { status: 400 },
      );
      if (isNew) {
        attachSessionCookie(response, sessionId);
      }
      return response;
    }

    if (!Number.isFinite(sourceSizeBytes) || sourceSizeBytes <= 0 || sourceSizeBytes > MAX_SIZE_BYTES) {
      const response = NextResponse.json(
        { error: "sourceSizeBytes must be finite and within bounds" },
        { status: 400 },
      );
      if (isNew) {
        attachSessionCookie(response, sessionId);
      }
      return response;
    }

    const warningLeadSeconds = normalizeWarningLead(body.warningLeadSeconds);

    const { job, isDuplicate } = await createOrGetQueuedJob({
      sessionId,
      sourceObjectKey,
      sourceFilename,
      sourceMimeType,
      sourceSizeBytes: Math.floor(sourceSizeBytes),
      warningLeadSeconds,
    });

    const kickDispatched = isDuplicate ? true : await notifyWorker(job.id);
    if (!kickDispatched && !isDuplicate) {
      logWarn({
        message: "Worker kick request failed",
        route: "/api/v1/jobs",
        sessionId,
        jobId: job.id,
        errorCode: "WORKER_KICK_FAILED",
      });
    }

    await observeQueueDepth();
    await incrementMetric("jobCreateRequests", 1);

    logInfo({
      message: "Job created",
      route: "/api/v1/jobs",
      sessionId,
      jobId: job.id,
      latencyMs: Date.now() - startedAt,
      isDuplicate,
      kickDispatched,
    });

    const response = NextResponse.json(
      {
        jobId: job.id,
        status: job.status,
        stage: job.stage,
        progressPct: job.progressPct,
        kickDispatched,
        isDuplicate,
      },
      { status: 202 },
    );

    if (isNew) {
      attachSessionCookie(response, sessionId);
    }

    return response;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await incrementMetric("jobCreateFailures", 1);

    logError({
      message: "Failed to create processing job",
      route: "/api/v1/jobs",
      sessionId,
      latencyMs: Date.now() - startedAt,
      errorCode: "JOB_CREATE_FAILED",
      error: message,
    });

    const response = NextResponse.json(
      { error: `Failed to create processing job: ${message}` },
      { status: 500 },
    );

    if (isNew) {
      attachSessionCookie(response, sessionId);
    }

    return response;
  }
}
