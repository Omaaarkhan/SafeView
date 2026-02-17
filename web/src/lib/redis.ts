import IORedis, { Redis as IORedisClient } from "ioredis";
import { Redis as UpstashRedis } from "@upstash/redis";
import { getRedisEnv, getRedisTcpUrl } from "@/lib/env";

type SetOptions = {
  nx?: boolean;
  ex?: number;
};

export interface RedisLike {
  hset(key: string, mapping: Record<string, string>): Promise<unknown>;
  hgetall<T = Record<string, unknown>>(key: string): Promise<T | null>;
  expire(key: string, seconds: number): Promise<unknown>;
  rpush(key: string, value: string): Promise<unknown>;
  lpop(key: string): Promise<string | null>;
  llen(key: string): Promise<number>;
  zcard(key: string): Promise<number>;
  get<T = string | null>(key: string): Promise<T | null>;
  set(key: string, value: string, options?: SetOptions): Promise<unknown>;
  sadd(key: string, value: string): Promise<unknown>;
  srem(key: string, value: string): Promise<unknown>;
  hincrby(key: string, field: string, amount: number): Promise<unknown>;
  zadd(key: string, input: Record<string, number>): Promise<unknown>;
  zrangebyscore(key: string, min: number, max: number, limit?: number): Promise<string[]>;
  zrem(key: string, member: string): Promise<number>;
  del(key: string): Promise<unknown>;
}

class UpstashAdapter implements RedisLike {
  constructor(private readonly client: UpstashRedis) {}

  async hset(key: string, mapping: Record<string, string>): Promise<unknown> {
    return this.client.hset(key, mapping);
  }

  async hgetall<T = Record<string, unknown>>(key: string): Promise<T | null> {
    const value = await this.client.hgetall<Record<string, unknown>>(key);
    if (!value || (typeof value === "object" && Object.keys(value as object).length === 0)) {
      return null;
    }
    return value as T;
  }

  async expire(key: string, seconds: number): Promise<unknown> {
    return this.client.expire(key, seconds);
  }

  async rpush(key: string, value: string): Promise<unknown> {
    return this.client.rpush(key, value);
  }

  async lpop(key: string): Promise<string | null> {
    return this.client.lpop<string>(key);
  }

  async llen(key: string): Promise<number> {
    return Number((await this.client.llen(key)) ?? 0);
  }

  async zcard(key: string): Promise<number> {
    return Number((await this.client.zcard(key)) ?? 0);
  }

  async get<T = string | null>(key: string): Promise<T | null> {
    return this.client.get<T>(key);
  }

  async set(key: string, value: string, options?: SetOptions): Promise<unknown> {
    return this.client.set(key, value, (options ?? {}) as never);
  }

  async sadd(key: string, value: string): Promise<unknown> {
    return this.client.sadd(key, value);
  }

  async srem(key: string, value: string): Promise<unknown> {
    return this.client.srem(key, value);
  }

  async hincrby(key: string, field: string, amount: number): Promise<unknown> {
    return this.client.hincrby(key, field, amount);
  }

  async zadd(key: string, input: Record<string, number>): Promise<unknown> {
    const entries = Object.entries(input).map(([member, score]) => ({
      member,
      score,
    }));
    if (entries.length === 0) {
      return 0;
    }
    return (this.client as never as { zadd: (...args: unknown[]) => unknown }).zadd(
      key,
      ...entries,
    );
  }

  async zrangebyscore(key: string, min: number, max: number, limit = 100): Promise<string[]> {
    const values = await this.client.zrange<string[]>(key, min, max, {
      byScore: true,
      offset: 0,
      count: limit,
    });
    return values ?? [];
  }

  async zrem(key: string, member: string): Promise<number> {
    return Number((await this.client.zrem(key, member)) ?? 0);
  }

  async del(key: string): Promise<unknown> {
    return this.client.del(key);
  }
}

class IORedisAdapter implements RedisLike {
  constructor(private readonly client: IORedisClient) {}

  async hset(key: string, mapping: Record<string, string>): Promise<unknown> {
    return this.client.hset(key, mapping);
  }

  async hgetall<T = Record<string, unknown>>(key: string): Promise<T | null> {
    const raw = await this.client.hgetall(key);
    if (!raw || Object.keys(raw).length === 0) {
      return null;
    }
    return raw as unknown as T;
  }

  async expire(key: string, seconds: number): Promise<unknown> {
    return this.client.expire(key, seconds);
  }

  async rpush(key: string, value: string): Promise<unknown> {
    return this.client.rpush(key, value);
  }

  async lpop(key: string): Promise<string | null> {
    const value = await this.client.lpop(key);
    return value ?? null;
  }

  async llen(key: string): Promise<number> {
    return Number(await this.client.llen(key));
  }

  async zcard(key: string): Promise<number> {
    return Number(await this.client.zcard(key));
  }

  async get<T = string | null>(key: string): Promise<T | null> {
    const value = await this.client.get(key);
    return (value as T | null) ?? null;
  }

  async set(key: string, value: string, options?: SetOptions): Promise<unknown> {
    if (options?.nx && options?.ex) {
      return this.client.set(key, value, "EX", options.ex, "NX");
    }

    if (options?.nx) {
      return this.client.set(key, value, "NX");
    }

    if (options?.ex) {
      return this.client.set(key, value, "EX", options.ex);
    }

    return this.client.set(key, value);
  }

  async sadd(key: string, value: string): Promise<unknown> {
    return this.client.sadd(key, value);
  }

  async srem(key: string, value: string): Promise<unknown> {
    return this.client.srem(key, value);
  }

  async hincrby(key: string, field: string, amount: number): Promise<unknown> {
    return this.client.hincrby(key, field, amount);
  }

  async zadd(key: string, input: Record<string, number>): Promise<unknown> {
    const entries = Object.entries(input).flatMap(([member, score]) => [String(score), member]);
    return this.client.zadd(key, ...entries);
  }

  async zrangebyscore(key: string, min: number, max: number, limit = 100): Promise<string[]> {
    return this.client.zrangebyscore(key, min, max, "LIMIT", 0, limit);
  }

  async zrem(key: string, member: string): Promise<number> {
    return Number(await this.client.zrem(key, member));
  }

  async del(key: string): Promise<unknown> {
    return this.client.del(key);
  }
}

let client: RedisLike | null = null;

export function getRedis(): RedisLike {
  if (client) {
    return client;
  }

  const tcpUrl = getRedisTcpUrl();
  if (tcpUrl) {
    client = new IORedisAdapter(new IORedis(tcpUrl));
    return client;
  }

  const env = getRedisEnv();
  if (!env.url || !env.token) {
    throw new Error(
      "Redis is not configured. Provide REDIS_URL for local Redis or Upstash REST env vars.",
    );
  }

  client = new UpstashAdapter(
    new UpstashRedis({
      url: env.url,
      token: env.token,
    }),
  );

  return client;
}
