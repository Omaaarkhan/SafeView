import { getRateLimitWindowSeconds } from "@/lib/env";
import { getRedis } from "@/lib/redis";

export type RateLimitResult = {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
};

function toNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }

  return fallback;
}

export async function consumeTokenBucket(input: {
  scope: string;
  maxTokens: number;
  windowSeconds?: number;
}): Promise<RateLimitResult> {
  const redis = getRedis();
  const now = Date.now() / 1000;
  const windowSeconds = input.windowSeconds ?? getRateLimitWindowSeconds();
  const refillRate = input.maxTokens / windowSeconds;
  const key = `safeview:rl:${input.scope}`;

  const raw = await redis.hgetall<Record<string, unknown>>(key);

  const storedTokens = toNumber(raw?.tokens, input.maxTokens);
  const storedRefill = toNumber(raw?.lastRefill, now);

  const elapsed = Math.max(0, now - storedRefill);
  const replenished = Math.min(
    input.maxTokens,
    storedTokens + elapsed * refillRate,
  );

  if (replenished < 1) {
    const retryAfter = Math.max(1, Math.ceil((1 - replenished) / refillRate));
    await redis.hset(key, {
      tokens: replenished.toFixed(6),
      lastRefill: now.toFixed(6),
    });
    await redis.expire(key, windowSeconds * 2);

    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: retryAfter,
    };
  }

  const nextTokens = replenished - 1;

  await redis.hset(key, {
    tokens: nextTokens.toFixed(6),
    lastRefill: now.toFixed(6),
  });
  await redis.expire(key, windowSeconds * 2);

  return {
    allowed: true,
    remaining: Math.floor(nextTokens),
    retryAfterSeconds: 0,
  };
}
