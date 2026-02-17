import { NextRequest, NextResponse } from "next/server";
import { getOwnedJobOrError } from "@/lib/job-access";
import { logInfo } from "@/lib/logger";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{
    jobId: string;
  }>;
};

export async function GET(
  request: NextRequest,
  context: RouteContext,
): Promise<NextResponse> {
  const { jobId } = await context.params;
  const owned = await getOwnedJobOrError(request, jobId);

  if ("response" in owned) {
    return owned.response;
  }

  const { job, sessionId } = owned;

  logInfo({
    message: "Job status requested",
    route: "/api/v1/jobs/[jobId]",
    jobId,
    sessionId,
    stage: job.stage,
  });

  return NextResponse.json({
    id: job.id,
    status: job.status,
    stage: job.stage,
    progressPct: job.progressPct,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    error: job.error,
    retryCount: job.retryCount,
    lastErrorCode: job.lastErrorCode,
  });
}
