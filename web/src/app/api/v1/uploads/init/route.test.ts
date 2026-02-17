import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const consumeTokenBucket = vi.fn();
const incrementMetric = vi.fn();
const createUploadUrl = vi.fn();
const buildUploadObjectKey = vi.fn();
const getOrCreateSessionId = vi.fn();
const attachSessionCookie = vi.fn();

vi.mock("@/lib/rate-limit", () => ({
  consumeTokenBucket,
}));

vi.mock("@/lib/metrics", () => ({
  incrementMetric,
}));

vi.mock("@/lib/storage", () => ({
  createUploadUrl,
  buildUploadObjectKey,
}));

vi.mock("@/lib/http", () => ({
  getClientIp: () => "127.0.0.1",
}));

vi.mock("@/lib/session", () => ({
  getOrCreateSessionId,
  attachSessionCookie,
}));

describe("/api/v1/uploads/init", () => {
  beforeEach(() => {
    consumeTokenBucket.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    getOrCreateSessionId.mockReturnValue({ sessionId: "session-1", isNew: false });
    buildUploadObjectKey.mockReturnValue("uploads/demo.mp4");
    createUploadUrl.mockResolvedValue("https://example-upload");
    incrementMetric.mockResolvedValue(undefined);
  });

  it("returns 400 on missing filename", async () => {
    const { POST } = await import("./route");

    const request = new NextRequest("http://localhost/api/v1/uploads/init", {
      method: "POST",
      body: JSON.stringify({ mimeType: "video/mp4", sizeBytes: 1000 }),
    });

    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toContain("filename");
  });

  it("returns upload URL payload", async () => {
    const { POST } = await import("./route");

    const request = new NextRequest("http://localhost/api/v1/uploads/init", {
      method: "POST",
      body: JSON.stringify({ filename: "clip.mp4", mimeType: "video/mp4", sizeBytes: 1000 }),
    });

    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.objectKey).toBe("uploads/demo.mp4");
    expect(payload.uploadUrl).toBe("https://example-upload");
  });
});
