import { randomUUID } from "node:crypto";
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { createLogger } from "../src/lib/logger.js";
import { createPrismaClient } from "../src/lib/prisma.js";
import { createRedisClient } from "../src/lib/redis.js";
import { createS3Client } from "../src/lib/s3.js";
import { hashPassword } from "../src/modules/auth/password.service.js";
import { createIngestionQueues, type IngestionQueues } from "../src/modules/ingestion/ingestion.queue.js";
import { getTestEnv } from "./test-helpers.js";

describe("Phase 5 Plan 5.1 Admin Operations, RBAC & Secret Redaction Integration", () => {
  const baseEnv = getTestEnv();
  const prisma = createPrismaClient(baseEnv.DATABASE_URL);
  const redis = createRedisClient(baseEnv.REDIS_URL);
  const s3 = createS3Client(baseEnv);
  const logger = createLogger("silent");
  const testRunId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const rateLimitPrefix = `lra:test-p5-rl:${testRunId}:`;
  const bullPrefix = `lra_test_p5_bull_${testRunId}`;

  let queues: IngestionQueues;
  let aiHealthServer: http.Server;
  let aiHealthUrl = "";
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    queues = createIngestionQueues(baseEnv.REDIS_URL, logger, { prefix: bullPrefix });
    aiHealthServer = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            embedding_provider: "gemini",
            embedding_model: "gemini-embedding-001",
            embedding_dim: 768,
            llm_provider: "gemini",
            allow_paid_fallback: false,
            ocr_enabled: true,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      aiHealthServer.listen(0, "127.0.0.1", () => {
        const addr = aiHealthServer.address() as { port: number };
        aiHealthUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => aiHealthServer.close(() => resolve()));
    await queues.close();
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await redis.quit();
    await prisma.$disconnect();
  });

  it("enforces strict ADMIN RBAC, manages users without self-lockout, retries jobs, redacts audit metadata, and exposes secret-free health", async () => {
    const env = { ...baseEnv, AI_SERVICE_URL: aiHealthUrl };
    const app = createApp({
      prisma,
      redis,
      env,
      s3,
      logger,
      ingestionQueues: queues,
      rateLimitPrefix,
    });

    const regularEmail = `p5-user-${randomUUID()}@example.com`;
    const adminEmail = `p5-admin-${randomUUID()}@example.com`;
    const password = "StrongPassword!123";

    const regUser = await request(app).post("/api/v1/auth/register").send({
      email: regularEmail,
      fullName: "Regular Counsel",
      password,
    });
    expect(regUser.status).toBe(201);
    const userToken = regUser.body.accessToken as string;
    const regularUserId = regUser.body.user.id as string;
    createdUserIds.push(regularUserId);

    const passwordHash = await hashPassword(password);
    const adminRow = await prisma.user.create({
      data: {
        email: adminEmail,
        fullName: "System Admin",
        passwordHash,
        role: "ADMIN",
      },
      select: { id: true },
    });
    createdUserIds.push(adminRow.id);

    const adminLogin = await request(app).post("/api/v1/auth/login").send({
      email: adminEmail,
      password,
    });
    expect(adminLogin.status).toBe(200);
    const adminToken = adminLogin.body.accessToken as string;

    // 1. Unauthenticated & regular USER rejected across all admin endpoints
    expect((await request(app).get("/api/v1/admin/users")).status).toBe(401);
    expect(
      (
        await request(app)
          .get("/api/v1/admin/users")
          .set("Authorization", `Bearer ${userToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get("/api/v1/admin/jobs")
          .set("Authorization", `Bearer ${userToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get("/api/v1/admin/audit-logs")
          .set("Authorization", `Bearer ${userToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get("/api/v1/admin/providers/health")
          .set("Authorization", `Bearer ${userToken}`)
      ).status,
    ).toBe(403);

    // 2. List users safely without passwordHash + protect admin self-lockout
    const listUsersRes = await request(app)
      .get("/api/v1/admin/users?limit=50")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(listUsersRes.status).toBe(200);
    expect(JSON.stringify(listUsersRes.body)).not.toContain("passwordHash");
    expect(JSON.stringify(listUsersRes.body)).not.toContain(passwordHash);

    const selfDeactivate = await request(app)
      .patch(`/api/v1/admin/users/${adminRow.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ isActive: false });
    expect(selfDeactivate.status).toBe(400);
    expect(selfDeactivate.body.error.code).toBe("CANNOT_DEACTIVATE_SELF");

    const selfDemote = await request(app)
      .patch(`/api/v1/admin/users/${adminRow.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ role: "USER" });
    expect(selfDemote.status).toBe(400);
    expect(selfDemote.body.error.code).toBe("CANNOT_DEMOTE_SELF");

    // Deactivating regular user revokes their active refresh sessions
    const deactivateTarget = await request(app)
      .patch(`/api/v1/admin/users/${regularUserId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ isActive: false });
    expect(deactivateTarget.status).toBe(200);
    expect(deactivateTarget.body.user.isActive).toBe(false);

    const activeSessionsAfter = await prisma.refreshSession.count({
      where: { userId: regularUserId, revokedAt: null },
    });
    expect(activeSessionsAfter).toBe(0);

    // 3. Seed failed job -> admin lists & retries cleanly
    const failedJudgment = await prisma.judgment.create({
      data: {
        userId: regularUserId,
        visibility: "PRIVATE",
        status: "FAILED",
        originalFilename: "retry_me.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 512,
        sha256Checksum: "d".repeat(64),
        objectKey: `users/${regularUserId}/judgments/${randomUUID()}.pdf`,
        errorCode: "PROVIDER_UNAVAILABLE",
        errorMessage: "Error with key=AIzaSySyntheticLeakCheck1234567890",
      },
    });
    const failedJob = await prisma.ingestionJob.create({
      data: {
        judgmentId: failedJudgment.id,
        userId: regularUserId,
        stage: "FAILED",
        status: "FAILED",
        progressPercent: 60,
        attemptCount: 1,
        errorCode: "PROVIDER_UNAVAILABLE",
        errorMessage: "Failed calling https://example.com?key=AIzaSySyntheticLeakCheck1234567890",
      },
    });

    const jobsList = await request(app)
      .get("/api/v1/admin/jobs?status=FAILED")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(jobsList.status).toBe(200);
    const listedJob = (jobsList.body.items as Array<{ id: string; errorMessage: string | null }>).find(
      (j) => j.id === failedJob.id,
    );
    expect(listedJob).toBeDefined();
    expect(listedJob?.errorMessage).not.toContain("AIzaSySyntheticLeakCheck1234567890");
    expect(listedJob?.errorMessage).toContain("[REDACTED]");

    const retryRes = await request(app)
      .post(`/api/v1/admin/jobs/${failedJob.id}/retry`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(retryRes.status).toBe(202);
    expect(retryRes.body.job.status).toBe("QUEUED");
    expect(retryRes.body.job.attemptCount).toBe(2);

    // 4. Audit logs redacts secret fields cleanly
    await prisma.auditLog.create({
      data: {
        actorUserId: adminRow.id,
        action: "SENSITIVE_DIAGNOSTIC_CHECK",
        resourceType: "system",
        metadataJson: {
          apiKey: "AIzaSyTopSecretMustRedact12345678",
          note: "Bearer super.secret.jwt.token",
        },
      },
    });
    const auditRes = await request(app)
      .get("/api/v1/admin/audit-logs?action=SENSITIVE_DIAGNOSTIC_CHECK")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(auditRes.status).toBe(200);
    const auditSerialized = JSON.stringify(auditRes.body);
    expect(auditSerialized).not.toContain("AIzaSyTopSecretMustRedact");
    expect(auditSerialized).not.toContain("super.secret.jwt.token");
    expect(auditSerialized).toContain("[REDACTED]");

    // 5. Provider health exposes live infrastructure health with zero secret leakage
    const healthRes = await request(app)
      .get("/api/v1/admin/providers/health")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe("healthy");
    expect(healthRes.body.services).toEqual({
      postgres: "ok",
      redis: "ok",
      storage: "ok",
      aiService: "ok",
    });
    const healthText = JSON.stringify(healthRes.body);
    expect(healthText).not.toContain(env.AI_SERVICE_INTERNAL_TOKEN);
    expect(healthText).not.toContain(env.DATABASE_URL);
    expect(healthText).not.toContain(env.S3_SECRET_KEY);
  });

  it("enforces per-user AI analysis rate limiting (429) on summarization endpoint", async () => {
    const rlApp = createApp({
      prisma,
      redis,
      env: baseEnv,
      s3,
      logger,
      ingestionQueues: queues,
      researchRateLimitMax: 1,
      rateLimitPrefix: `${rateLimitPrefix}ai:`,
    });

    const email = `p5-rl-${randomUUID()}@example.com`;
    const reg = await request(rlApp).post("/api/v1/auth/register").send({
      email,
      fullName: "Rate Limit Test",
      password: "StrongPassword!123",
    });
    expect(reg.status).toBe(201);
    const token = reg.body.accessToken as string;
    const userId = reg.body.user.id as string;
    createdUserIds.push(userId);

    const missingId = randomUUID();
    const first = await request(rlApp)
      .post(`/api/v1/judgments/${missingId}/summarize`)
      .set("Authorization", `Bearer ${token}`)
      .send({});
    expect(first.status).toBe(404);

    const second = await request(rlApp)
      .post(`/api/v1/judgments/${missingId}/summarize`)
      .set("Authorization", `Bearer ${token}`)
      .send({});
    expect(second.status).toBe(429);
    expect(second.body.error.code).toBe("RATE_LIMITED");
  });
});
