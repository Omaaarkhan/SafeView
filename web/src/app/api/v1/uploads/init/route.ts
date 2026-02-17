import { NextRequest, NextResponse } from "next/server";
import { getRateLimitMaxUploadInit } from "@/lib/env";
import { getClientIp } from "@/lib/http";
import { logError, logInfo } from "@/lib/logger";
import { incrementMetric } from "@/lib/metrics";
import { consumeTokenBucket } from "@/lib/rate-limit";
import { attachSessionCookie, getOrCreateSessionId } from "@/lib/session";
import { buildUploadObjectKey, createUploadUrl } from "@/lib/storage";

export const runtime = "nodejs";

const MAX_SIZE_BYTES = 500 * 1024 * 1024;
const MAX_DURATION_SECONDS = 10 * 60;
const ACCEPTED_MIME_TYPES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-matroska",
]);

type UploadInitRequest = {
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
};

export async function POST(request: NextRequest): Promise<NextResponse> {
  const startedAt = Date.now();
  const { sessionId, isNew } = getOrCreateSessionId(request);

  try {
    const clientIp = getClientIp(request);
    const rateLimit = await consumeTokenBucket({
      scope: `${sessionId}:${clientIp}:upload_init`,
      maxTokens: getRateLimitMaxUploadInit(),
    });

    if (!rateLimit.allowed) {
      await incrementMetric("rateLimitDeniedUploadInit", 1);
      const limited = NextResponse.json(
        {
          error: "Rate limit exceeded for upload init",
          retryAfterSeconds: rateLimit.retryAfterSeconds,
        },
        { status: 429 },
      );
      if (isNew) {
        attachSessionCookie(limited, sessionId);
      }
      return limited;
    }

    const body = (await request.json()) as UploadInitRequest;
    const filename = body.filename?.trim();
    const mimeType = body.mimeType?.trim() ?? "";
    const sizeBytes = typeof body.sizeBytes === "number" ? body.sizeBytes : NaN;

    if (!filename) {
      const response = NextResponse.json({ error: "filename is required" }, { status: 400 });
      if (isNew) {
        attachSessionCookie(response, sessionId);
      }
      return response;
    }

    if (!ACCEPTED_MIME_TYPES.has(mimeType)) {
      const response = NextResponse.json(
        { error: `Unsupported MIME type: ${mimeType || "unknown"}` },
        { status: 400 },
      );
      if (isNew) {
        attachSessionCookie(response, sessionId);
      }
      return response;
    }

    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_SIZE_BYTES) {
      const response = NextResponse.json(
        { error: `sizeBytes must be a finite number > 0 and <= ${MAX_SIZE_BYTES}` },
        { status: 400 },
      );
      if (isNew) {
        attachSessionCookie(response, sessionId);
      }
      return response;
    }

    const objectKey = buildUploadObjectKey(filename);
    const uploadUrl = await createUploadUrl({ objectKey, mimeType });

    const response = NextResponse.json({
      uploadUrl,
      objectKey,
      requiredHeaders: {
        "Content-Type": mimeType,
      },
      acceptedMimeTypes: Array.from(ACCEPTED_MIME_TYPES),
      maxSizeBytes: MAX_SIZE_BYTES,
      maxDurationSeconds: MAX_DURATION_SECONDS,
    });

    if (isNew) {
      attachSessionCookie(response, sessionId);
    }

    await incrementMetric("uploadInitRequests", 1);

    logInfo({
      message: "Upload init created",
      route: "/api/v1/uploads/init",
      sessionId,
      latencyMs: Date.now() - startedAt,
      objectKey,
    });

    return response;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await incrementMetric("uploadInitFailures", 1);

    logError({
      message: "Upload init failed",
      route: "/api/v1/uploads/init",
      sessionId,
      latencyMs: Date.now() - startedAt,
      errorCode: "UPLOAD_INIT_FAILED",
      error: message,
    });

    const response = NextResponse.json(
      { error: `Failed to initialize upload: ${message}` },
      { status: 500 },
    );

    if (isNew) {
      attachSessionCookie(response, sessionId);
    }

    return response;
  }
}
