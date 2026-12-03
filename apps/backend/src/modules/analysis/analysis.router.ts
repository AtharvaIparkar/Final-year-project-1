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
import {
  compareJudgmentsBodySchema,
  judgmentIdParamsSchema,
  refreshQuerySchema,
  summarizeBodySchema,
} from "./analysis.schemas.js";
import { createAnalysisService } from "./analysis.service.js";

export function createAnalysisRouter({
  prisma,
  redis,
  env,
  logger,
  aiClient,
  analysisRateLimitMax = 30,
  analysisRateLimitPrefix = "lra:rl:v1:analysis:",
}: {
  prisma: AppPrismaClient;
  redis: Redis;
  env: AppEnv;
  logger: Logger;
  aiClient: JudgmentAiClient;
  analysisRateLimitMax?: number;
  analysisRateLimitPrefix?: string;
}): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, env);
  const service = createAnalysisService({ prisma, logger, aiClient });

  const aiAnalysisRateLimiter = createRateLimiter({
    redis,
    windowMs: 60_000,
    max: analysisRateLimitMax,
    prefix: analysisRateLimitPrefix,
    keyGenerator: (req: Request) => req.user?.id || req.ip || "anonymous",
  });

  router.use(requireAuth);

  // Registered before /:id routes so static path segment /compare always takes precedence
  router.post(
    "/compare",
    aiAnalysisRateLimiter,
    validateRequest({ body: compareJudgmentsBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const result = await service.compareJudgments({
          userId: req.user.id,
          input: req.body,
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });
        res.status(200).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/:id/summary",
    validateRequest({ params: judgmentIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const { id } = req.params as { id: string };
        res.status(200).json(await service.getJudgmentSummary({ userId: req.user.id, judgmentId: id }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/:id/summarize",
    aiAnalysisRateLimiter,
    validateRequest({ params: judgmentIdParamsSchema, body: summarizeBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const { id } = req.params as { id: string };
        const body = (req.body ?? { forceRefresh: false }) as { forceRefresh?: boolean };
        const result = await service.summarizeJudgment({
          userId: req.user.id,
          judgmentId: id,
          forceRefresh: Boolean(body.forceRefresh),
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });
        res.status(200).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/:id/entities",
    validateRequest({ params: judgmentIdParamsSchema, query: refreshQuerySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const { id } = req.params as { id: string };
        const { refresh } = refreshQuerySchema.parse(req.query);
        const result = await service.getEntitiesAndTimeline({
          userId: req.user.id,
          judgmentId: id,
          refresh,
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });
        res.status(200).json({
          judgmentId: result.judgmentId,
          extractedAt: result.extractedAt,
          cached: result.cached,
          entities: result.entities,
          total: result.entities.length,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/:id/timeline",
    validateRequest({ params: judgmentIdParamsSchema, query: refreshQuerySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const { id } = req.params as { id: string };
        const { refresh } = refreshQuerySchema.parse(req.query);
        const result = await service.getEntitiesAndTimeline({
          userId: req.user.id,
          judgmentId: id,
          refresh,
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });
        res.status(200).json({
          judgmentId: result.judgmentId,
          extractedAt: result.extractedAt,
          cached: result.cached,
          timeline: result.timeline,
          total: result.timeline.length,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
