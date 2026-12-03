import { Router, type NextFunction, type Request, type Response } from "express";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { createRequireAuth } from "../../middleware/auth.middleware.js";
import { AppError } from "../../middleware/error-handler.js";
import { validateRequest } from "../../middleware/validate.js";
import {
  attachJudgmentBodySchema,
  createWorkspaceBodySchema,
  updateWorkspaceBodySchema,
  workspaceIdParamsSchema,
  workspaceJudgmentParamsSchema,
} from "./workspace.schemas.js";
import { createWorkspaceService } from "./workspace.service.js";

export function createWorkspacesRouter({
  prisma,
  env,
  logger,
}: {
  prisma: AppPrismaClient;
  env: AppEnv;
  logger: Logger;
}): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, env);
  const service = createWorkspaceService({ prisma, logger });

  router.use(requireAuth);

  router.get("/", async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
        return;
      }
      res.status(200).json(await service.listWorkspaces(req.user.id));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    "/",
    validateRequest({ body: createWorkspaceBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const result = await service.createWorkspace({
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
    "/:id",
    validateRequest({ params: workspaceIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        res.status(200).json(
          await service.getWorkspaceDetail({
            userId: req.user.id,
            workspaceId: String(req.params["id"]),
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  router.patch(
    "/:id",
    validateRequest({ params: workspaceIdParamsSchema, body: updateWorkspaceBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        res.status(200).json(
          await service.updateWorkspace({
            userId: req.user.id,
            workspaceId: String(req.params["id"]),
            input: req.body,
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/:id",
    validateRequest({ params: workspaceIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        res.status(200).json(
          await service.deleteWorkspace({
            userId: req.user.id,
            workspaceId: String(req.params["id"]),
            requestId: req.requestId || "unknown",
            ipAddress: req.ip ?? null,
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/:id/judgments",
    validateRequest({ params: workspaceIdParamsSchema, body: attachJudgmentBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const result = await service.attachJudgment({
          userId: req.user.id,
          workspaceId: String(req.params["id"]),
          judgmentId: (req.body as { judgmentId: string }).judgmentId,
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });
        res.status(200).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/:id/judgments/:judgmentId",
    validateRequest({ params: workspaceJudgmentParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        res.status(200).json(
          await service.detachJudgment({
            userId: req.user.id,
            workspaceId: String(req.params["id"]),
            judgmentId: String(req.params["judgmentId"]),
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
