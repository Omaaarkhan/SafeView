import { NextRequest, NextResponse } from "next/server";
import { getOwnedJobOrError } from "@/lib/job-access";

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

  const { job } = owned;

  if (job.status !== "completed") {
    return NextResponse.json(
      { error: "Job is not complete yet." },
      { status: 409 },
    );
  }

  return NextResponse.json({
    id: job.id,
    summary: job.summary,
    events: job.events,
    graph: job.graph,
    safeVideoUrl: `/api/v1/jobs/${job.id}/artifact?kind=safe_video`,
    reportPdfUrl: `/api/v1/jobs/${job.id}/artifact?kind=pdf`,
  });
}
