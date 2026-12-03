import { Router } from "express";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { createRequireAuth, requireRole } from "../../middleware/auth.middleware.js";
import { createRateLimiter } from "../../middleware/rate-limit.js";
import { validateRequest } from "../../middleware/validate.js";
import { createAuthController } from "./auth.controller.js";
import { loginBodySchema, registerBodySchema } from "./auth.schemas.js";

export interface AuthRouterDeps {
  prisma: AppPrismaClient;
  redis: Redis;
  env: AppEnv;
  logger: Logger;
  authRateLimitMax?: number;
  authRateLimitPrefix?: string;
}

export function createAuthRouter({
  prisma,
  redis,
  env,
  logger,
  authRateLimitMax = 20,
  authRateLimitPrefix = "lra:rl:auth:",
}: AuthRouterDeps): Router {
  const router = Router();
  const controller = createAuthController({ prisma, env, logger });
  const requireAuth = createRequireAuth(prisma, env);

  const authRateLimiter = createRateLimiter({
    redis,
    windowMs: 60_000,
    max: authRateLimitMax,
    prefix: authRateLimitPrefix,
  });

  router.post(
    "/register",
    authRateLimiter,
    validateRequest({ body: registerBodySchema }),
    controller.register,
  );

  router.post(
    "/login",
    authRateLimiter,
    validateRequest({ body: loginBodySchema }),
    controller.login,
  );

  router.post("/refresh", authRateLimiter, controller.refresh);
  router.post("/logout", controller.logout);
  router.get("/me", requireAuth, controller.me);
  router.post("/revoke-sessions", requireAuth, controller.revokeSessions);
  router.get("/admin-check", requireAuth, requireRole("ADMIN"), controller.adminCheck);

  return router;
}
