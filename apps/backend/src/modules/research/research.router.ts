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
import { askResearchBodySchema, chatSessionIdParamsSchema } from "./research.schemas.js";
import { createResearchService } from "./research.service.js";

export function createResearchRouter({
  prisma,
  redis,
  env,
  logger,
  aiClient,
  researchRateLimitMax = 30,
  researchRateLimitPrefix = "lra:rl:v1:research:",
}: {
  prisma: AppPrismaClient;
  redis: Redis;
  env: AppEnv;
  logger: Logger;
  aiClient: JudgmentAiClient;
  researchRateLimitMax?: number;
  researchRateLimitPrefix?: string;
}): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, env);
  const service = createResearchService({ prisma, env, logger, aiClient });

  const researchRateLimiter = createRateLimiter({
    redis,
    windowMs: 60_000,
    max: researchRateLimitMax,
    prefix: researchRateLimitPrefix,
    keyGenerator: (req: Request) => req.user?.id || req.ip || "anonymous",
  });

  router.use(requireAuth);

  router.post(
    "/ask",
    researchRateLimiter,
    validateRequest({ body: askResearchBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const result = await service.askQuestion({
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

  return router;
}

export function createChatsRouter({
  prisma,
  env,
  logger,
  aiClient,
}: {
  prisma: AppPrismaClient;
  env: AppEnv;
  logger: Logger;
  aiClient: JudgmentAiClient;
}): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, env);
  const service = createResearchService({ prisma, env, logger, aiClient });

  router.use(requireAuth);

  router.get("/", async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
        return;
      }
      res.status(200).json(await service.listChatSessions(req.user.id));
    } catch (error) {
      next(error);
    }
  });

  router.get(
    "/:id",
    validateRequest({ params: chatSessionIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        res.status(200).json(
          await service.getChatSessionDetail({
            userId: req.user.id,
            sessionId: String(req.params["id"]),
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/:id",
    validateRequest({ params: chatSessionIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        res.status(200).json(
          await service.deleteChatSession({
            userId: req.user.id,
            sessionId: String(req.params["id"]),
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
