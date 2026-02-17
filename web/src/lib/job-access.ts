import { NextRequest, NextResponse } from "next/server";
import { getRateLimitMaxPoll } from "@/lib/env";
import { getClientIp } from "@/lib/http";
import { getJobById } from "@/lib/jobs";
import { incrementMetric } from "@/lib/metrics";
import { consumeTokenBucket } from "@/lib/rate-limit";
import { readSessionId } from "@/lib/session";

export async function getOwnedJobOrError(
  request: NextRequest,
  jobId: string,
): Promise<
  | {
      job: NonNullable<Awaited<ReturnType<typeof getJobById>>>;
      sessionId: string;
    }
  | { response: NextResponse }
> {
  const sessionId = readSessionId(request);
  if (!sessionId) {
    return {
      response: NextResponse.json({ error: "Session required." }, { status: 401 }),
    };
  }

  const clientIp = getClientIp(request);
  const rateLimit = await consumeTokenBucket({
    scope: `${sessionId}:${clientIp}:job_poll`,
    maxTokens: getRateLimitMaxPoll(),
  });

  if (!rateLimit.allowed) {
    await incrementMetric("rateLimitDeniedPoll", 1);
    return {
      response: NextResponse.json(
        {
          error: "Polling rate limit exceeded",
          retryAfterSeconds: rateLimit.retryAfterSeconds,
        },
        { status: 429 },
      ),
    };
  }

  const job = await getJobById(jobId);
  if (!job || job.sessionId !== sessionId) {
    return {
      response: NextResponse.json({ error: "Job not found." }, { status: 404 }),
    };
  }

  return {
    job,
    sessionId,
  };
}
