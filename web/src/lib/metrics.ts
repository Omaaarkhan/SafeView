import { getDelayedQueueKey, getDeadQueueKey, getMetricsHashKey, getQueueKey } from "@/lib/env";
import { getRedis } from "@/lib/redis";

export async function incrementMetric(field: string, amount = 1): Promise<void> {
  const redis = getRedis();
  await redis.hincrby(getMetricsHashKey(), field, amount);
}

export async function observeQueueDepth(): Promise<void> {
  const redis = getRedis();
  const [mainDepth, delayedDepth, deadDepth] = await Promise.all([
    redis.llen(getQueueKey()),
    redis.zcard(getDelayedQueueKey()),
    redis.llen(getDeadQueueKey()),
  ]);

  await redis.hset(getMetricsHashKey(), {
    queueDepthMain: String(mainDepth ?? 0),
    queueDepthDelayed: String(delayedDepth ?? 0),
    queueDepthDead: String(deadDepth ?? 0),
    queueDepthObservedAt: new Date().toISOString(),
  });
}

export async function getMetricsSnapshot(): Promise<Record<string, unknown>> {
  const redis = getRedis();
  const hash = await redis.hgetall<Record<string, unknown>>(getMetricsHashKey());
  return hash ?? {};
}
