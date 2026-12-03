import { rateLimit, type RateLimitRequestHandler } from "express-rate-limit";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import type { Redis } from "ioredis";
import type { Request, Response } from "express";

interface RateLimiterOptions {
  redis: Redis;
  windowMs: number;
  max: number;
  prefix: string;
  keyGenerator?: (req: Request) => string;
}

export function createRateLimiter({
  redis,
  windowMs,
  max,
  prefix,
  keyGenerator,
}: RateLimiterOptions): RateLimitRequestHandler {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    ...(keyGenerator ? { keyGenerator } : {}),
    store: new RedisStore({
      prefix,
      sendCommand: (...args: string[]) =>
        redis.call(args[0]!, ...args.slice(1)) as Promise<RedisReply>,
    }),
    handler: (req: Request, res: Response) => {
      res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: "Too many requests, please try again later",
          requestId: req.requestId || "unknown",
        },
      });
    },
  });
}
