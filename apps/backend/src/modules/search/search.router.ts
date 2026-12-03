import { Router, type NextFunction, type Request, type Response } from "express";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { createRequireAuth } from "../../middleware/auth.middleware.js";
import { AppError } from "../../middleware/error-handler.js";
import { createRateLimiter } from "../../middleware/rate-limit.js";
import { validateRequest } from "../../middleware/validate.js";
import type { JudgmentAiClient } from "../judgments/judgment.ai-client.js";
import { hybridSearchBodySchema } from "./search.schemas.js";
import { createSearchService } from "./search.service.js";

export function createSearchRouter({
  prisma,
  redis,
  env,
  logger,
  aiClient,
  searchRateLimitMax = 60,
  searchRateLimitPrefix = "lra:rl:v1:search:",
}: {
  prisma: AppPrismaClient;
  redis: Redis;
  env: AppEnv;
  logger: Logger;
  aiClient: JudgmentAiClient;
  searchRateLimitMax?: number;
  searchRateLimitPrefix?: string;
}): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, env);
  const service = createSearchService({ prisma, env, logger, aiClient });

  const searchRateLimiter = createRateLimiter({
    redis,
    windowMs: 60_000,
    max: searchRateLimitMax,
    prefix: searchRateLimitPrefix,
    keyGenerator: (req: Request) => req.user?.id || req.ip || "anonymous",
  });

  router.use(requireAuth);
  router.use(searchRateLimiter);

  const handleSearch = async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
        return;
      }
      const result = await service.searchPassages({
        userId: req.user.id,
        input: req.body,
        requestId: req.requestId || "unknown",
        ipAddress: req.ip ?? null,
      });
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  };

  router.post("/hybrid", validateRequest({ body: hybridSearchBodySchema }), handleSearch);
  router.post("/", validateRequest({ body: hybridSearchBodySchema }), handleSearch);

  return router;
}
