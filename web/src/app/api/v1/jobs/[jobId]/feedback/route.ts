import { NextRequest, NextResponse } from "next/server";
import { appendFeedback, getJobById } from "@/lib/jobs";
import { FeedbackLabel } from "@/lib/types";
import { readSessionId } from "@/lib/session";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{
    jobId: string;
  }>;
};

type FeedbackRequest = {
  eventId?: string;
  label?: FeedbackLabel;
  note?: string;
};

const VALID_LABELS = new Set<FeedbackLabel>([
  "false_positive",
  "false_negative",
  "correct",
]);

export async function POST(
  request: NextRequest,
  context: RouteContext,
): Promise<NextResponse> {
  const sessionId = readSessionId(request);
  if (!sessionId) {
    return NextResponse.json({ error: "Session required." }, { status: 401 });
  }

  const { jobId } = await context.params;
  const job = await getJobById(jobId);
  if (!job || job.sessionId !== sessionId) {
    return NextResponse.json({ error: "Job not found." }, { status: 404 });
  }

  const body = (await request.json()) as FeedbackRequest;
  const eventId = body.eventId?.trim() ?? "";
  const label = body.label;
  const note = typeof body.note === "string" ? body.note.trim() : "";

  if (!eventId) {
    return NextResponse.json({ error: "eventId is required" }, { status: 400 });
  }

  if (!label || !VALID_LABELS.has(label)) {
    return NextResponse.json({ error: "Invalid label" }, { status: 400 });
  }

  const found = job.events.some((event) => event.id === eventId);
  if (!found) {
    return NextResponse.json({ error: "Unknown eventId for this job" }, { status: 400 });
  }

  await appendFeedback({
    jobId,
    sessionId,
    eventId,
    label,
    note: note.length > 0 ? note : null,
  });

  return NextResponse.json({ ok: true });
}
