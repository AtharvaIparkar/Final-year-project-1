import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { createLogger } from "../src/lib/logger.js";
import { createPrismaClient } from "../src/lib/prisma.js";
import { createRedisClient } from "../src/lib/redis.js";
import { createS3Client } from "../src/lib/s3.js";
import { validateRequest } from "../src/middleware/validate.js";
import { getTestEnv } from "./test-helpers.js";

describe("Backend Health, Security Middleware & Redis Integration Tests", () => {
  const env = getTestEnv();
  const logger = createLogger("silent");
  const prisma = createPrismaClient(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);
  const s3 = createS3Client(env);
  const testPrefix = `lra:test-rl:${Date.now()}:`;

  const app = createApp({
    env,
    logger,
    prisma,
    redis,
    s3,
    rateLimitMax: 5,
    rateLimitPrefix: testPrefix,
    mountTestRoutes: (v1Router) => {
      v1Router.post(
        "/test-validate",
        validateRequest({ body: z.object({ query: z.string().min(2) }) }),
        (req, res) => res.status(200).json({ ok: true, query: req.body.query }),
      );
    },
  });

  beforeAll(async () => {
    await prisma.$connect();
    await redis.ping();
  });

  afterAll(async () => {
    const keys = await redis.keys(`${testPrefix}*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  });

  it("returns 200 on GET /health with Helmet security headers and X-Request-Id", async () => {
    const res = await request(app).get("/health").set("X-Request-Id", "health-req-1");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
    expect(res.headers["x-request-id"]).toBe("health-req-1");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("verifies live PostgreSQL, Redis, and SeaweedFS S3 connectivity on GET /api/v1/health", async () => {
    const res = await request(app).get("/api/v1/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.dependencies.postgres).toBe("up");
    expect(res.body.dependencies.redis).toBe("up");
    expect(res.body.dependencies.s3).toBe("up");
  });

  it("applies explicit CORS credentials for allowed origin and omits for disallowed origin", async () => {
    const allowed = await request(app)
      .get("/health")
      .set("Origin", "http://localhost:5173");
    expect(allowed.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");

    const disallowed = await request(app)
      .get("/health")
      .set("Origin", "https://evil.example.com");
    expect(disallowed.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("returns 400 VALIDATION_ERROR on invalid /api/v1 payload and enforces Redis rate limit", async () => {
    const invalid = await request(app)
      .post("/api/v1/test-validate")
      .send({ query: "x" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("VALIDATION_ERROR");

    // Exhaust remaining requests (2 used so far out of 5 max)
    await request(app).post("/api/v1/test-validate").send({ query: "ok" });
    await request(app).post("/api/v1/test-validate").send({ query: "ok" });
    await request(app).post("/api/v1/test-validate").send({ query: "ok" });

    const limited = await request(app)
      .post("/api/v1/test-validate")
      .send({ query: "ok" });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
  });
});
