import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const consumeTokenBucket = vi.fn();
const createOrGetQueuedJob = vi.fn();
const incrementMetric = vi.fn();
const observeQueueDepth = vi.fn();
const getOrCreateSessionId = vi.fn();
const attachSessionCookie = vi.fn();

vi.mock("@/lib/rate-limit", () => ({
  consumeTokenBucket,
}));

vi.mock("@/lib/jobs", () => ({
  createOrGetQueuedJob,
}));

vi.mock("@/lib/metrics", () => ({
  incrementMetric,
  observeQueueDepth,
}));

vi.mock("@/lib/http", () => ({
  getClientIp: () => "127.0.0.1",
}));

vi.mock("@/lib/session", () => ({
  getOrCreateSessionId,
  attachSessionCookie,
}));

vi.mock("@/lib/env", async () => {
  const original = await vi.importActual<typeof import("@/lib/env")>("@/lib/env");
  return {
    ...original,
    getWorkerKickConfig: () => ({ url: "", token: "" }),
  };
});

describe("/api/v1/jobs", () => {
  beforeEach(() => {
    consumeTokenBucket.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    getOrCreateSessionId.mockReturnValue({ sessionId: "session-1", isNew: false });
    incrementMetric.mockResolvedValue(undefined);
    observeQueueDepth.mockResolvedValue(undefined);
    createOrGetQueuedJob.mockResolvedValue({
      isDuplicate: true,
      job: {
        id: "job-1",
        status: "queued",
        stage: "queued",
        progressPct: 5,
      },
    });
  });

  it("returns duplicate flag when idempotency hit", async () => {
    const { POST } = await import("./route");

    const request = new NextRequest("http://localhost/api/v1/jobs", {
      method: "POST",
      body: JSON.stringify({
        sourceObjectKey: "uploads/x.mp4",
        sourceFilename: "x.mp4",
        sourceMimeType: "video/mp4",
        sourceSizeBytes: 1000,
        warningLeadSeconds: 3,
      }),
    });

    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(202);
    expect(payload.isDuplicate).toBe(true);
    expect(payload.jobId).toBe("job-1");
  });
});
