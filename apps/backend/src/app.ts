import type { S3Client } from "@aws-sdk/client-s3";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { Router, type Express, type Request, type Response } from "express";
import helmet from "helmet";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { pinoHttp } from "pino-http";
import type { AppEnv } from "./config/env.js";
import type { AppPrismaClient } from "./lib/prisma.js";
import { createErrorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { createRateLimiter } from "./middleware/rate-limit.js";
import { requestIdMiddleware } from "./middleware/request-id.js";
import { createAuthRouter } from "./modules/auth/auth.router.js";
import { createHealthRouter } from "./modules/health/health.router.js";
import {
  createIngestionQueues,
  type IngestionQueues,
} from "./modules/ingestion/ingestion.queue.js";
import {
  createJudgmentAiClient,
  type JudgmentAiClient,
} from "./modules/judgments/judgment.ai-client.js";
import { createJudgmentsRouter } from "./modules/judgments/judgment.router.js";
import type { JudgmentStorage } from "./modules/judgments/judgment.storage.js";
import { createChatsRouter, createResearchRouter } from "./modules/research/research.router.js";
import { createSearchRouter } from "./modules/search/search.router.js";
import { createAdminRouter } from "./modules/admin/admin.router.js";
import { createAnalysisRouter } from "./modules/analysis/analysis.router.js";
import { createDashboardRouter } from "./modules/dashboard/dashboard.router.js";
import { createReportsRouter } from "./modules/reports/reports.router.js";
import { createWorkspacesRouter } from "./modules/workspaces/workspace.router.js";

export interface AppDependencies {
  env: AppEnv;
  logger: Logger;
  prisma: AppPrismaClient;
  redis: Redis;
  s3: S3Client;
  judgmentStorage?: JudgmentStorage;
  judgmentAiClient?: JudgmentAiClient;
  ingestionQueues?: IngestionQueues;
  rateLimitMax?: number;
  rateLimitPrefix?: string;
  authRateLimitMax?: number;
  authRateLimitPrefix?: string;
  uploadRateLimitMax?: number;
  uploadRateLimitPrefix?: string;
  searchRateLimitMax?: number;
  searchRateLimitPrefix?: string;
  researchRateLimitMax?: number;
  researchRateLimitPrefix?: string;
  mountTestRoutes?: (v1Router: Router) => void;
}

export function createApp({
  env,
  logger,
  prisma,
  redis,
  s3,
  judgmentStorage,
  judgmentAiClient,
  ingestionQueues,
  rateLimitMax,
  rateLimitPrefix = "lra:rl:v1:",
  authRateLimitMax,
  authRateLimitPrefix = `${rateLimitPrefix}auth:`,
  uploadRateLimitMax = 30,
  uploadRateLimitPrefix = `${rateLimitPrefix}upload:`,
  searchRateLimitMax = 60,
  searchRateLimitPrefix = `${rateLimitPrefix}search:`,
  researchRateLimitMax = 30,
  researchRateLimitPrefix = `${rateLimitPrefix}research:`,
  mountTestRoutes,
}: AppDependencies): Express {
  const app = express();

  app.set("trust proxy", env.TRUST_PROXY);
  app.disable("x-powered-by");

  app.use(requestIdMiddleware);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.requestId,
      autoLogging: env.NODE_ENV !== "test",
    }),
  );
  app.use(helmet());
  const allowedOrigins = new Set(
    env.CORS_ORIGIN.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );

  app.use(
    cors({
      origin: (requestOrigin, callback) => {
        if (!requestOrigin || allowedOrigins.has(requestOrigin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
    }),
  );
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false, limit: "1mb" }));
  app.use(cookieParser());

  app.get("/health", (_req: Request, res: Response) => {
    res.status(200).json({ status: "ok" });
  });

  const effectiveRateLimitMax = rateLimitMax ?? env.RATE_LIMIT_MAX ?? 120;
  const effectiveAuthRateLimitMax = authRateLimitMax ?? env.RATE_LIMIT_AUTH_MAX ?? 20;

  const v1Router = Router();
  v1Router.use(
    createRateLimiter({
      redis,
      windowMs: 60_000,
      max: effectiveRateLimitMax,
      prefix: rateLimitPrefix,
    }),
  );
  v1Router.use("/health", createHealthRouter({ env, prisma, redis, s3 }));
  v1Router.use(
    "/auth",
    createAuthRouter({
      prisma,
      redis,
      env,
      logger,
      authRateLimitMax: effectiveAuthRateLimitMax,
      authRateLimitPrefix,
    }),
  );
  const resolvedAiClient = judgmentAiClient ?? createJudgmentAiClient({ env, logger });
  const resolvedQueues = ingestionQueues ?? createIngestionQueues(env.REDIS_URL, logger);
  v1Router.use(
    "/judgments",
    createAnalysisRouter({
      prisma,
      redis,
      env,
      logger,
      aiClient: resolvedAiClient,
      analysisRateLimitMax: researchRateLimitMax,
      analysisRateLimitPrefix: `${rateLimitPrefix}analysis:`,
    }),
  );
  v1Router.use(
    "/judgments",
    createJudgmentsRouter({
      prisma,
      redis,
      env,
      logger,
      s3,
      ...(judgmentStorage ? { storage: judgmentStorage } : {}),
      aiClient: resolvedAiClient,
      queues: resolvedQueues,
      uploadRateLimitMax,
      uploadRateLimitPrefix,
    }),
  );
  v1Router.use("/workspaces", createWorkspacesRouter({ prisma, env, logger }));
  v1Router.use(
    "/search",
    createSearchRouter({
      prisma,
      redis,
      env,
      logger,
      aiClient: resolvedAiClient,
      searchRateLimitMax,
      searchRateLimitPrefix,
    }),
  );
  v1Router.use(
    "/research",
    createResearchRouter({
      prisma,
      redis,
      env,
      logger,
      aiClient: resolvedAiClient,
      researchRateLimitMax,
      researchRateLimitPrefix,
    }),
  );
  v1Router.use(
    "/chats",
    createChatsRouter({
      prisma,
      env,
      logger,
      aiClient: resolvedAiClient,
    }),
  );
  v1Router.use("/dashboard", createDashboardRouter({ prisma, env }));
  v1Router.use(
    "/reports",
    createReportsRouter({
      prisma,
      env,
      logger,
      s3Client: s3,
    }),
  );
  v1Router.use(
    "/admin",
    createAdminRouter({
      prisma,
      redis,
      s3,
      env,
      logger,
      queues: resolvedQueues,
    }),
  );
  mountTestRoutes?.(v1Router);

  app.use("/api/v1", v1Router);

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
