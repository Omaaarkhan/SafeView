import { NextRequest, NextResponse } from "next/server";
import { getMetricsAdminToken, getWorkerCleanupConfig } from "@/lib/env";

export const runtime = "nodejs";

function isAuthorized(request: NextRequest): boolean {
  const token = getMetricsAdminToken();
  if (!token) {
    return false;
  }
  return request.headers.get("x-admin-token") === token;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const worker = getWorkerCleanupConfig();
  if (!worker.url) {
    return NextResponse.json(
      { error: "Worker cleanup URL is not configured" },
      { status: 503 },
    );
  }

  try {
    const response = await fetch(worker.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(worker.token ? { Authorization: `Bearer ${worker.token}` } : {}),
      },
      cache: "no-store",
    });

    const payload = await response.json().catch(() => ({}));

    if (!response.ok) {
      return NextResponse.json(
        {
          error: "Worker cleanup request failed",
          status: response.status,
          payload,
        },
        { status: 502 },
      );
    }

    return NextResponse.json({ ok: true, worker: payload });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json(
      { error: `Cleanup trigger failed: ${message}` },
      { status: 500 },
    );
  }
}
