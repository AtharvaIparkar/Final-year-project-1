import type { S3Client } from "@aws-sdk/client-s3";
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { Role } from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { createRequireAuth, requireRole } from "../../middleware/auth.middleware.js";
import { AppError } from "../../middleware/error-handler.js";
import { validateRequest } from "../../middleware/validate.js";
import type { IngestionQueues } from "../ingestion/ingestion.queue.js";
import {
  adminJobIdParamsSchema,
  adminUserIdParamsSchema,
  listAdminAuditLogsQuerySchema,
  listAdminJobsQuerySchema,
  listAdminUsersQuerySchema,
  updateAdminUserBodySchema,
} from "./admin.schemas.js";
import { createAdminService } from "./admin.service.js";

export function createAdminRouter({
  prisma,
  redis,
  s3,
  env,
  logger,
  queues,
}: {
  prisma: AppPrismaClient;
  redis: Redis;
  s3: S3Client;
  env: AppEnv;
  logger: Logger;
  queues: IngestionQueues;
}): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, env);
  const service = createAdminService({ prisma, redis, s3, env, logger, queues });

  router.use(requireAuth, requireRole("ADMIN"));

  router.get(
    "/users",
    validateRequest({ query: listAdminUsersQuerySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const query = listAdminUsersQuerySchema.parse(req.query);
        res.status(200).json(await service.listUsers(query));
      } catch (error) {
        next(error);
      }
    },
  );

  router.patch(
    "/users/:id",
    validateRequest({ params: adminUserIdParamsSchema, body: updateAdminUserBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const { id } = req.params as { id: string };
        const result = await service.updateUser({
          actorUserId: req.user.id,
          targetUserId: id,
          input: req.body as { role?: Role; isActive?: boolean },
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
    "/jobs",
    validateRequest({ query: listAdminJobsQuerySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const query = listAdminJobsQuerySchema.parse(req.query);
        res.status(200).json(await service.listJobs(query));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/jobs/:id/retry",
    validateRequest({ params: adminJobIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const { id } = req.params as { id: string };
        const result = await service.retryJob({
          actorUserId: req.user.id,
          jobId: id,
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });
        res.status(202).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/audit-logs",
    validateRequest({ query: listAdminAuditLogsQuerySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const query = listAdminAuditLogsQuerySchema.parse(req.query);
        res.status(200).json(await service.listAuditLogs(query));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get("/providers/health", async (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json(await service.getProvidersHealth());
    } catch (error) {
      next(error);
    }
  });

  return router;
}
