import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import path from "node:path";

const CONCURRENCY = Number.parseInt(process.env["PERF_CONCURRENCY"] ?? "10", 10);
const TOTAL_REQUESTS = Number.parseInt(process.env["PERF_TOTAL_REQUESTS"] ?? "60", 10);
const P95_THRESHOLD_MS = Number.parseFloat(process.env["PERF_P95_MS"] ?? "500");

function percentile(sorted, pct) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((pct / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function runBatch(label, fn) {
  const durations = [];
  let okCount = 0;
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= TOTAL_REQUESTS) break;
      const start = performance.now();
      const status = await fn();
      const elapsed = performance.now() - start;
      durations.push(elapsed);
      if (status >= 200 && status < 300) okCount += 1;
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  durations.sort((a, b) => a - b);
  const stats = {
    p50: Number(percentile(durations, 50).toFixed(2)),
    p95: Number(percentile(durations, 95).toFixed(2)),
    p99: Number(percentile(durations, 99).toFixed(2)),
    okCount,
    total: TOTAL_REQUESTS,
  };
  console.log(`[perf-smoke] ${label}:`, JSON.stringify(stats));
  return stats;
}

async function startEmbeddedBackend() {
  const distDir = path.resolve(process.cwd(), "apps/backend/dist/src");
  const { parseEnv } = await import(pathToFileURL(path.join(distDir, "config/env.js")).href);
  const { createApp } = await import(pathToFileURL(path.join(distDir, "app.js")).href);
  const { createLogger } = await import(pathToFileURL(path.join(distDir, "lib/logger.js")).href);
  const { createPrismaClient } = await import(pathToFileURL(path.join(distDir, "lib/prisma.js")).href);
  const { createRedisClient } = await import(pathToFileURL(path.join(distDir, "lib/redis.js")).href);
  const { createS3Client } = await import(pathToFileURL(path.join(distDir, "lib/s3.js")).href);
  const { createIngestionQueues } = await import(
    pathToFileURL(path.join(distDir, "modules/ingestion/ingestion.queue.js")).href
  );

  const env = parseEnv({
    ...process.env,
    NODE_ENV: "test",
    BACKEND_PORT: "4099",
    LOG_LEVEL: "warn",
    DATABASE_URL:
      process.env["DATABASE_URL"] ??
      "postgresql://postgres:postgres_dev_only@localhost:5436/legal_research?schema=public",
    REDIS_URL: process.env["REDIS_URL"] ?? "redis://localhost:6380",
    JWT_ACCESS_SECRET: "perf-smoke-access-secret-minimum-32-chars",
    JWT_REFRESH_SECRET: "perf-smoke-refresh-secret-minimum-32-chars",
    CORS_ORIGIN: "http://localhost:5179",
    S3_ENDPOINT: process.env["S3_ENDPOINT"] ?? "http://localhost:9002",
    S3_BUCKET: process.env["S3_BUCKET"] ?? "legal-judgments",
    S3_ACCESS_KEY: process.env["S3_ACCESS_KEY"] ?? "seaweed_dev_key",
    S3_SECRET_KEY: process.env["S3_SECRET_KEY"] ?? "seaweed_dev_secret",
    AI_SERVICE_URL: "http://127.0.0.1:8010",
    AI_SERVICE_INTERNAL_TOKEN: "perf-smoke-internal-token",
    RATE_LIMIT_MAX: "2000",
    RATE_LIMIT_AUTH_MAX: "200",
  });

  const prisma = createPrismaClient(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);
  const s3 = createS3Client(env);
  const logger = createLogger("silent");
  const ingestionQueues = createIngestionQueues(env.REDIS_URL, logger, {
    prefix: `lra_perf_bull_${Date.now()}`,
  });
  const app = createApp({
    env,
    logger,
    prisma,
    redis,
    s3,
    ingestionQueues,
    rateLimitMax: 2000,
    rateLimitPrefix: `lra:perf-rl:${Date.now()}:`,
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    cleanupUser: async (userId) => {
      if (userId) {
        await prisma.auditLog.deleteMany({ where: { actorUserId: userId } });
        await prisma.user.deleteMany({ where: { id: userId } });
      }
    },
    close: async () => {
      await Promise.allSettled([ingestionQueues.close(), redis.quit(), prisma.$disconnect()]);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function main() {
  const externalBase = process.env["PERF_BASE_URL"]?.replace(/\/+$/, "");
  const embedded = externalBase ? null : await startEmbeddedBackend();
  const baseUrl = externalBase ?? embedded.baseUrl;
  let createdUserId = null;

  try {
    const email = `perf-smoke-${crypto.randomUUID()}@example.com`;
    const password = "PerfSmokePassword!2026";

    const regRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, fullName: "Perf Smoke User", password }),
    });
    if (!regRes.ok) {
      throw new Error(`Register failed with HTTP ${regRes.status}: ${await regRes.text()}`);
    }
    const regJson = await regRes.json();
    const token = regJson.accessToken;
    createdUserId = regJson.user.id;

    const healthStats = await runBatch("GET /api/v1/health", async () => {
      const r = await fetch(`${baseUrl}/api/v1/health`);
      await r.arrayBuffer();
      return r.status;
    });

    const dashboardStats = await runBatch("GET /api/v1/dashboard/summary", async () => {
      const r = await fetch(`${baseUrl}/api/v1/dashboard/summary`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      await r.arrayBuffer();
      return r.status;
    });

    const judgmentsStats = await runBatch("GET /api/v1/judgments", async () => {
      const r = await fetch(`${baseUrl}/api/v1/judgments?page=1&limit=20`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      await r.arrayBuffer();
      return r.status;
    });

    const searchStats = await runBatch("POST /api/v1/search/hybrid (keyword)", async () => {
      const r = await fetch(`${baseUrl}/api/v1/search/hybrid`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ query: "Section 302 IPC", mode: "keyword", limit: 10 }),
      });
      await r.arrayBuffer();
      return r.status;
    });

    for (const [name, stats] of [
      ["health", healthStats],
      ["dashboard", dashboardStats],
      ["judgments", judgmentsStats],
      ["keyword-search", searchStats],
    ]) {
      if (stats.okCount !== stats.total) {
        throw new Error(`${name} had non-2xx responses: ${stats.okCount}/${stats.total}`);
      }
      if (stats.p95 > P95_THRESHOLD_MS) {
        throw new Error(`${name} p95 ${stats.p95}ms exceeded ${P95_THRESHOLD_MS}ms threshold`);
      }
    }

    console.log(
      `PASS: All performance smoke checks passed under ${P95_THRESHOLD_MS}ms p95 (concurrency=${CONCURRENCY}, requests=${TOTAL_REQUESTS}).`,
    );
  } finally {
    if (embedded) {
      await embedded.cleanupUser(createdUserId);
      await embedded.close();
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
