import type { AppEnv } from "../src/config/env.js";

export function getTestEnv(): AppEnv {
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl) {
    throw new Error("DATABASE_URL environment variable must be set for integration tests");
  }

  return {
    NODE_ENV: "test",
    BACKEND_PORT: 4000,
    LOG_LEVEL: "silent",
    DATABASE_URL: databaseUrl,
    REDIS_URL: process.env["REDIS_URL"] ?? "redis://localhost:6380",
    JWT_ACCESS_SECRET: "test-access-secret-minimum-32-characters-long",
    JWT_REFRESH_SECRET: "test-refresh-secret-minimum-32-characters-long",
    JWT_ACCESS_TTL: "15m",
    JWT_REFRESH_TTL: "7d",
    JWT_ISSUER: "legal-research-assistant",
    JWT_AUDIENCE: "legal-research-web",
    COOKIE_SECURE: false,
    TRUST_PROXY: false,
    CORS_ORIGIN: "http://localhost:5173",
    S3_ENDPOINT: process.env["S3_ENDPOINT"] ?? "http://localhost:9002",
    S3_REGION: "us-east-1",
    S3_BUCKET: process.env["S3_BUCKET"] ?? "legal-judgments",
    S3_ACCESS_KEY: process.env["S3_ACCESS_KEY"] ?? "seaweed_dev_key",
    S3_SECRET_KEY: process.env["S3_SECRET_KEY"] ?? "seaweed_dev_secret",
    AI_SERVICE_URL: "http://127.0.0.1:18999",
    AI_SERVICE_INTERNAL_TOKEN: "test-internal-service-token",
    MAX_UPLOAD_MB: 50,
    MAX_PDF_PAGES: 500,
    AI_INGEST_TIMEOUT_MS: 300_000,
    OUTBOX_RELAY_INTERVAL_MS: 5_000,
    EMBEDDING_PROVIDER: "gemini",
    EMBEDDING_MODEL: "gemini-embedding-001",
    EMBEDDING_MODEL_VERSION: "001",
    EMBEDDING_DIM: 768,
    EMBEDDING_BATCH_SIZE: 16,
  };
}
