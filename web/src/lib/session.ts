import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getSessionCookieMaxAgeSeconds, getSessionSigningSecret } from "@/lib/env";

export const SESSION_COOKIE_NAME = "sv_session";

function sign(sessionId: string): string {
  return createHmac("sha256", getSessionSigningSecret())
    .update(sessionId)
    .digest("hex");
}

function isSafeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);

  if (left.length !== right.length) {
    return false;
  }

  return timingSafeEqual(left, right);
}

function parseCookieValue(value: string): string | null {
  const pieces = value.split(".");
  if (pieces.length !== 2) {
    return null;
  }

  const [sessionId, signature] = pieces;
  if (!sessionId || !signature) {
    return null;
  }

  const expected = sign(sessionId);
  if (!isSafeEqual(signature, expected)) {
    return null;
  }

  return sessionId;
}

function serializeCookieValue(sessionId: string): string {
  return `${sessionId}.${sign(sessionId)}`;
}

export function readSessionId(request: NextRequest): string | null {
  const value = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!value) {
    return null;
  }

  return parseCookieValue(value);
}

export function getOrCreateSessionId(request: NextRequest): {
  sessionId: string;
  isNew: boolean;
} {
  const existing = readSessionId(request);
  if (existing) {
    return {
      sessionId: existing,
      isNew: false,
    };
  }

  return {
    sessionId: randomUUID(),
    isNew: true,
  };
}

export function attachSessionCookie(
  response: NextResponse,
  sessionId: string,
): void {
  response.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: serializeCookieValue(sessionId),
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: getSessionCookieMaxAgeSeconds(),
  });
}
