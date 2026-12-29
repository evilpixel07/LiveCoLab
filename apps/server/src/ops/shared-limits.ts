import type { FastifyBaseLogger } from "fastify";
import type { Redis } from "ioredis";

/** Whether the user may do one more thing now. */
export type UserLimit = (userId: string) => boolean | Promise<boolean>;

// Redis runs a script alone and by its own clock, so instances share one budget per user.
const TOKEN_BUCKET = `
local time = redis.call('TIME')
local now = time[1] * 1000 + time[2] / 1000
local burst, perMs = tonumber(ARGV[1]), tonumber(ARGV[2]) / 1000
local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'last')
local tokens = tonumber(bucket[1]) or burst
tokens = math.min(burst, tokens + math.max(0, now - (tonumber(bucket[2]) or now)) * perMs)
local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'last', string.format('%.3f', now))
redis.call('PEXPIRE', KEYS[1], math.ceil(burst / perMs))
return allowed`;

const WINDOW = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local max, windowMs = tonumber(ARGV[1]), tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - windowMs)
local count = redis.call('ZCARD', KEYS[1])
if count >= max then return 0 end
redis.call('ZADD', KEYS[1], now, time[1] .. '-' .. time[2] .. '-' .. count)
redis.call('PEXPIRE', KEYS[1], windowMs)
return 1`;

/**
 * The user limits, shared by every instance when there is Redis (PRD D22, D73). While Redis does
 * not answer, `local`, the limit of one instance, decides: people can go on, still limited.
 */
export function sharedLimits(redis: Redis | null, log: FastifyBaseLogger) {
  const shared = (script: string, name: string, args: number[], local: UserLimit): UserLimit => {
    if (redis === null) return local;
    let failing = false;
    return async (userId) => {
      try {
        const allowed = await redis.eval(script, 1, `limit:${name}:${userId}`, ...args);
        failing = false;
        return allowed === 1;
      } catch (err) {
        if (!failing)
          log.warn(
            { reason: (err as Error).message, limit: name },
            "shared rate limit unavailable",
          );
        failing = true;
        return local(userId);
      }
    };
  };
  return {
    bucket: (name: string, limit: { burst: number; perSecond: number }, local: UserLimit) =>
      shared(TOKEN_BUCKET, name, [limit.burst, limit.perSecond], local),
    window: (name: string, limit: { max: number; windowMs: number }, local: UserLimit) =>
      shared(WINDOW, name, [limit.max, limit.windowMs], local),
  };
}
