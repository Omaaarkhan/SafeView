import { NextRequest, NextResponse } from "next/server";
import { attachSessionCookie, getOrCreateSessionId } from "@/lib/session";

export const runtime = "nodejs";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const { sessionId, isNew } = getOrCreateSessionId(request);
  const response = NextResponse.json({ ok: true });

  if (isNew) {
    attachSessionCookie(response, sessionId);
  }

  return response;
}
