import { NextRequest, NextResponse } from "next/server";
import { getOwnedJobOrError } from "@/lib/job-access";
import { createDownloadUrl } from "@/lib/storage";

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
  const kind = request.nextUrl.searchParams.get("kind");

  if (!kind || (kind !== "safe_video" && kind !== "pdf")) {
    return NextResponse.json({ error: "Invalid artifact kind." }, { status: 400 });
  }

  const owned = await getOwnedJobOrError(request, jobId);
  if ("response" in owned) {
    return owned.response;
  }

  const { job } = owned;

  const objectKey =
    kind === "pdf"
      ? job.artifacts.reportPdfObjectKey
      : job.artifacts.safeVideoObjectKey;

  if (!objectKey) {
    return NextResponse.json(
      { error: "Artifact unavailable." },
      { status: 404 },
    );
  }

  try {
    const signedUrl = await createDownloadUrl(objectKey);
    return NextResponse.redirect(signedUrl, 307);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json(
      { error: `Unable to create artifact download URL: ${message}` },
      { status: 500 },
    );
  }
}
