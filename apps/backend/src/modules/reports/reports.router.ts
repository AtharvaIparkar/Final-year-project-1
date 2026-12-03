import type { S3Client } from "@aws-sdk/client-s3";
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { createRequireAuth } from "../../middleware/auth.middleware.js";
import { AppError } from "../../middleware/error-handler.js";
import { validateRequest } from "../../middleware/validate.js";
import { exportReportBodySchema, reportIdParamsSchema } from "./reports.schemas.js";
import { createReportsService } from "./reports.service.js";

export function createReportsRouter({
  prisma,
  env,
  logger,
  s3Client,
}: {
  prisma: AppPrismaClient;
  env: AppEnv;
  logger: Logger;
  s3Client?: S3Client | undefined;
}): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, env);
  const service = createReportsService({ prisma, env, logger, s3Client });

  router.use(requireAuth);

  router.get("/", async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
        return;
      }
      res.status(200).json(await service.listReports(req.user.id));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    "/export",
    validateRequest({ body: exportReportBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const result = await service.exportReport({
          userId: req.user.id,
          input: req.body,
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });
        res.status(201).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/:id/download",
    validateRequest({ params: reportIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const { id } = req.params as { id: string };
        const file = await service.downloadReport({ userId: req.user.id, reportId: id });
        res.setHeader("Content-Type", file.mimeType);
        res.setHeader("Content-Disposition", `attachment; filename="${file.filename}"`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, no-store");
        res.status(200).send(file.buffer);
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/:id",
    validateRequest({ params: reportIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const { id } = req.params as { id: string };
        const result = await service.deleteReport({
          userId: req.user.id,
          reportId: id,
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
