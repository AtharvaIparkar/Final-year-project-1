import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { S3Client } from "@aws-sdk/client-s3";
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Redis } from "ioredis";
import multer from "multer";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { createRequireAuth } from "../../middleware/auth.middleware.js";
import { AppError } from "../../middleware/error-handler.js";
import { createRateLimiter } from "../../middleware/rate-limit.js";
import { validateRequest } from "../../middleware/validate.js";
import type { IngestionQueues } from "../ingestion/ingestion.queue.js";
import type { JudgmentAiClient } from "./judgment.ai-client.js";
import { createJudgmentController } from "./judgment.controller.js";
import {
  judgmentIdParamsSchema,
  listJudgmentChunksQuerySchema,
  listJudgmentsQuerySchema,
  updateJudgmentMetadataBodySchema,
} from "./judgment.schemas.js";
import { createJudgmentService } from "./judgment.service.js";
import { createJudgmentStorage, type JudgmentStorage } from "./judgment.storage.js";

export interface JudgmentsRouterDeps {
  prisma: AppPrismaClient;
  redis: Redis;
  env: AppEnv;
  logger: Logger;
  s3: S3Client;
  storage?: JudgmentStorage;
  aiClient: JudgmentAiClient;
  queues: IngestionQueues;
  uploadRateLimitMax?: number;
  uploadRateLimitPrefix?: string;
}

export function createJudgmentsRouter({
  prisma,
  redis,
  env,
  logger,
  s3,
  storage,
  aiClient,
  queues,
  uploadRateLimitMax = 30,
  uploadRateLimitPrefix = "lra:rl:v1:upload:",
}: JudgmentsRouterDeps): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, env);

  const resolvedStorage =
    storage ??
    createJudgmentStorage({
      s3,
      bucket: env.S3_BUCKET,
      logger,
    });

  const service = createJudgmentService({
    prisma,
    env,
    logger,
    storage: resolvedStorage,
    aiClient,
    queues,
  });
  const controller = createJudgmentController(service);

  const uploadTempDir = path.join(os.tmpdir(), "lra-pdf-uploads");
  fs.mkdirSync(uploadTempDir, { recursive: true });

  const uploadMiddleware = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, uploadTempDir),
      filename: (_req, _file, cb) => cb(null, `${crypto.randomUUID()}.upload`),
    }),
    limits: {
      fileSize: env.MAX_UPLOAD_MB * 1024 * 1024,
      files: 1,
    },
  }).single("file");

  const handleUploadMulter = (req: Request, res: Response, next: NextFunction): void => {
    uploadMiddleware(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          next(
            new AppError(
              413,
              "FILE_TOO_LARGE",
              `PDF file exceeds maximum upload limit of ${env.MAX_UPLOAD_MB} MB`,
            ),
          );
          return;
        }
        next(new AppError(400, "INVALID_UPLOAD", err.message));
        return;
      }
      next(err);
    });
  };

  const uploadRateLimiter = createRateLimiter({
    redis,
    windowMs: 60_000,
    max: uploadRateLimitMax,
    prefix: uploadRateLimitPrefix,
    keyGenerator: (req: Request) => req.user?.id || req.ip || "anonymous",
  });

  router.use(requireAuth);

  router.post(
    "/upload",
    uploadRateLimiter,
    handleUploadMulter,
    controller.upload,
  );

  router.get(
    "/",
    validateRequest({ query: listJudgmentsQuerySchema }),
    controller.list,
  );

  router.get(
    "/:id",
    validateRequest({ params: judgmentIdParamsSchema }),
    controller.detail,
  );

  router.get(
    "/:id/status",
    validateRequest({ params: judgmentIdParamsSchema }),
    controller.status,
  );

  router.patch(
    "/:id/metadata",
    validateRequest({
      params: judgmentIdParamsSchema,
      body: updateJudgmentMetadataBodySchema,
    }),
    controller.updateMetadata,
  );

  router.get(
    "/:id/file",
    validateRequest({ params: judgmentIdParamsSchema }),
    controller.streamFile,
  );

  router.post(
    "/:id/retry",
    validateRequest({ params: judgmentIdParamsSchema }),
    controller.retry,
  );

  router.get(
    "/:id/chunks",
    validateRequest({
      params: judgmentIdParamsSchema,
      query: listJudgmentChunksQuerySchema,
    }),
    controller.listChunks,
  );

  router.delete(
    "/:id",
    validateRequest({ params: judgmentIdParamsSchema }),
    controller.remove,
  );

  return router;
}
