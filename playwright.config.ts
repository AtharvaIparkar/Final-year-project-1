import fs from "node:fs";
import { chromium, defineConfig, devices } from "@playwright/test";

const databaseUrl =
  process.env["DATABASE_URL"] ??
  "postgresql://postgres:postgres_dev_only@localhost:5436/legal_research?schema=public";
const redisUrl = process.env["REDIS_URL"] ?? "redis://localhost:6380";
const s3Endpoint = process.env["S3_ENDPOINT"] ?? "http://localhost:9002";
const s3Bucket = process.env["S3_BUCKET"] ?? "legal-judgments";
const s3AccessKey = process.env["S3_ACCESS_KEY"] ?? "seaweed_dev_key";
const s3SecretKey = process.env["S3_SECRET_KEY"] ?? "seaweed_dev_secret";
const aiInternalToken =
  process.env["AI_SERVICE_INTERNAL_TOKEN"] ?? "e2e-internal-service-token";

const hasBundledChromium = fs.existsSync(chromium.executablePath());

const aiPython =
  process.platform === "win32" ? ".venv\\Scripts\\python.exe" : ".venv/bin/python";

const useLiveGemini = process.env["PW_USE_LIVE_GEMINI"] === "true";
const e2eMockGeminiPort = process.env["MOCK_GEMINI_PORT"] ?? "18099";
const e2eAiPort = process.env["E2E_AI_PORT"] ?? "8010";
const e2eBackendPort = process.env["E2E_BACKEND_PORT"] ?? "4010";
const e2eFrontendPort = process.env["E2E_FRONTEND_PORT"] ?? "5179";

process.env["E2E_BACKEND_URL"] = `http://localhost:${e2eBackendPort}`;
process.env["E2E_AI_URL"] = `http://127.0.0.1:${e2eAiPort}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  use: {
    baseURL: `http://localhost:${e2eFrontendPort}`,
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(hasBundledChromium ? {} : { channel: "chrome" }),
      },
    },
  ],
  webServer: [
    ...(!useLiveGemini
      ? [
          {
            command: "node e2e/mock-gemini-server.mjs",
            port: Number.parseInt(e2eMockGeminiPort, 10),
            reuseExistingServer: Boolean(process.env["PW_REUSE_SERVER"]),
            timeout: 15_000,
            env: {
              ...process.env,
              MOCK_GEMINI_PORT: e2eMockGeminiPort,
            },
          },
        ]
      : []),
    {
      command: `${aiPython} -m uvicorn app.main:create_app --factory --host 127.0.0.1 --port ${e2eAiPort}`,
      cwd: "services/ai-service",
      port: Number.parseInt(e2eAiPort, 10),
      reuseExistingServer: Boolean(process.env["PW_REUSE_SERVER"]),
      timeout: 30_000,
      env: {
        ...process.env,
        APP_ENV: "test",
        AI_SERVICE_PORT: e2eAiPort,
        AI_SERVICE_INTERNAL_TOKEN: aiInternalToken,
        ALLOW_PAID_FALLBACK: "false",
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
        ...(!useLiveGemini
          ? {
              GEMINI_API_BASE_URL: `http://127.0.0.1:${e2eMockGeminiPort}/v1beta`,
              GEMINI_API_KEY: "synthetic-e2e-test-key",
            }
          : {}),
      },
    },
    {
      command: "node dist/src/server.js",
      cwd: "apps/backend",
      port: Number.parseInt(e2eBackendPort, 10),
      reuseExistingServer: Boolean(process.env["PW_REUSE_SERVER"]),
      timeout: 30_000,
      env: {
        ...process.env,
        NODE_ENV: "test",
        BACKEND_PORT: e2eBackendPort,
        LOG_LEVEL: "warn",
        DATABASE_URL: databaseUrl,
        REDIS_URL: redisUrl,
        JWT_ACCESS_SECRET:
          process.env["JWT_ACCESS_SECRET"] ?? "e2e-access-secret-minimum-32-characters-long",
        JWT_REFRESH_SECRET:
          process.env["JWT_REFRESH_SECRET"] ?? "e2e-refresh-secret-minimum-32-characters-long",
        JWT_ACCESS_TTL: "15m",
        JWT_REFRESH_TTL: "7d",
        COOKIE_SECURE: "false",
        TRUST_PROXY: "false",
        CORS_ORIGIN: `http://localhost:${e2eFrontendPort}`,
        S3_ENDPOINT: s3Endpoint,
        S3_REGION: "us-east-1",
        S3_BUCKET: s3Bucket,
        S3_ACCESS_KEY: s3AccessKey,
        S3_SECRET_KEY: s3SecretKey,
        AI_SERVICE_URL: `http://127.0.0.1:${e2eAiPort}`,
        AI_SERVICE_INTERNAL_TOKEN: aiInternalToken,
        OUTBOX_RELAY_INTERVAL_MS: "1000",
        RATE_LIMIT_MAX: "600",
        RATE_LIMIT_AUTH_MAX: "200",
      },
    },
    {
      command: `node ../../node_modules/vite/bin/vite.js --host localhost --port ${e2eFrontendPort} --strictPort`,
      cwd: "apps/frontend",
      port: Number.parseInt(e2eFrontendPort, 10),
      reuseExistingServer: Boolean(process.env["PW_REUSE_SERVER"]),
      timeout: 30_000,
      env: {
        ...process.env,
        VITE_API_BASE_URL: `http://localhost:${e2eBackendPort}/api/v1`,
      },
    },
  ],
});
