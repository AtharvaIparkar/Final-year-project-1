import { HeadBucketCommand, type S3Client } from "@aws-sdk/client-s3";
import { Router, type Request, type Response } from "express";
import type { Redis } from "ioredis";
import type { AppEnv } from "../../config/env.js";
import type { AppPrismaClient } from "../../lib/prisma.js";

interface HealthRouterDeps {
  env: AppEnv;
  prisma: AppPrismaClient;
  redis: Redis;
  s3: S3Client;
}

type DependencyState = "up" | "down";

async function checkPostgres(prisma: AppPrismaClient): Promise<DependencyState> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return "up";
  } catch {
    return "down";
  }
}

async function checkRedis(redis: Redis): Promise<DependencyState> {
  try {
    const reply = await redis.ping();
    return reply === "PONG" ? "up" : "down";
  } catch {
    return "down";
  }
}

async function checkS3(s3: S3Client, bucket: string): Promise<DependencyState> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    return "up";
  } catch {
    return "down";
  }
}

async function checkAiService(
  env: AppEnv,
  requestId: string,
): Promise<DependencyState | "unreachable"> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${env.AI_SERVICE_URL}/internal/v1/health`, {
      method: "GET",
      headers: {
        "X-Internal-Token": env.AI_SERVICE_INTERNAL_TOKEN,
        "X-Request-Id": requestId,
      },
      signal: controller.signal,
    });
    return res.ok ? "up" : "down";
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

export function createHealthRouter({ env, prisma, redis, s3 }: HealthRouterDeps): Router {
  const router = Router();

  router.get("/", async (req: Request, res: Response) => {
    const [postgres, redisStatus, s3Status, aiService] = await Promise.all([
      checkPostgres(prisma),
      checkRedis(redis),
      checkS3(s3, env.S3_BUCKET),
      checkAiService(env, req.requestId),
    ]);

    const coreHealthy = postgres === "up" && redisStatus === "up" && s3Status === "up";
    res.status(coreHealthy ? 200 : 503).json({
      status: coreHealthy ? "ok" : "degraded",
      service: "backend",
      dependencies: {
        postgres,
        redis: redisStatus,
        s3: s3Status,
        aiService,
      },
    });
  });

  return router;
}
