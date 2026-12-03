import { Router, type NextFunction, type Request, type Response } from "express";
import type { AppEnv } from "../../config/env.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { createRequireAuth } from "../../middleware/auth.middleware.js";
import { AppError } from "../../middleware/error-handler.js";
import { getUserDashboardSummary } from "./dashboard.service.js";

export function createDashboardRouter({
  prisma,
  env,
}: {
  prisma: AppPrismaClient;
  env: AppEnv;
}): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, env);

  router.use(requireAuth);

  router.get("/summary", async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
        return;
      }
      res.status(200).json(await getUserDashboardSummary(prisma, req.user.id));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
