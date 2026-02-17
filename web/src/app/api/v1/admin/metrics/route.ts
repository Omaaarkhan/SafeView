import { NextRequest, NextResponse } from "next/server";
import { getDeadQueueKey, getDelayedQueueKey, getMetricsAdminToken, getQueueKey } from "@/lib/env";
import { getMetricsSnapshot } from "@/lib/metrics";
import { getRedis } from "@/lib/redis";

export const runtime = "nodejs";

function isAuthorized(request: NextRequest): boolean {
  const token = getMetricsAdminToken();
  if (!token) {
    return false;
  }
  return request.headers.get("x-admin-token") === token;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const redis = getRedis();
  const [metrics, queueDepth, delayedDepth, deadDepth] = await Promise.all([
    getMetricsSnapshot(),
    redis.llen(getQueueKey()),
    redis.zcard(getDelayedQueueKey()),
    redis.llen(getDeadQueueKey()),
  ]);

  return NextResponse.json({
    metrics,
    queues: {
      main: queueDepth ?? 0,
      delayed: delayedDepth ?? 0,
      dead: deadDepth ?? 0,
    },
  });
}
