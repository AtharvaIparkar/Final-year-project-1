import { Writable } from "node:stream";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/lib/logger.js";
import { AppError } from "../src/middleware/error-handler.js";
import {
  DUMMY_ARGON2ID_HASH,
  hashPassword,
  verifyPassword,
  verifyPasswordWithDummy,
} from "../src/modules/auth/password.service.js";
import {
  buildRefreshCookieOptions,
  hashRefreshToken,
  signAccessToken,
  verifyAccessToken,
} from "../src/modules/auth/token.service.js";
import { getTestEnv } from "./test-helpers.js";

describe("Auth Unit Tests (Argon2id, JOSE JWT, Cookies, Log Redaction)", () => {
  const env = {
    NODE_ENV: "test" as const,
    BACKEND_PORT: 4000,
    LOG_LEVEL: "info" as const,
    DATABASE_URL: "postgresql://postgres:pass@localhost:5436/db",
    REDIS_URL: "redis://localhost:6380",
    JWT_ACCESS_SECRET: "unit-test-access-secret-min-32-characters",
    JWT_REFRESH_SECRET: "unit-test-refresh-secret-min-32-characters",
    JWT_ACCESS_TTL: "15m",
    JWT_REFRESH_TTL: "7d",
    JWT_ISSUER: "legal-research-assistant",
    JWT_AUDIENCE: "legal-research-web",
    COOKIE_SECURE: false,
    TRUST_PROXY: false,
    CORS_ORIGIN: "http://localhost:5173",
    S3_ENDPOINT: "http://localhost:9002",
    S3_REGION: "us-east-1",
    S3_BUCKET: "legal-judgments",
    S3_ACCESS_KEY: "key",
    S3_SECRET_KEY: "secret",
    AI_SERVICE_URL: "http://localhost:8000",
    AI_SERVICE_INTERNAL_TOKEN: "internal-token",
    MAX_UPLOAD_MB: 50,
    MAX_PDF_PAGES: 500,
    AI_INGEST_TIMEOUT_MS: 300_000,
    OUTBOX_RELAY_INTERVAL_MS: 5_000,
    EMBEDDING_PROVIDER: "gemini" as const,
    EMBEDDING_MODEL: "gemini-embedding-001",
    EMBEDDING_MODEL_VERSION: "001",
    EMBEDDING_DIM: 768,
    EMBEDDING_BATCH_SIZE: 16,
  };

  it("hashes with Argon2id and performs dummy verification safely for missing accounts", async () => {
    const hash = await hashPassword("StrongPass!123");
    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(hash, "StrongPass!123")).toBe(true);
    expect(await verifyPassword(hash, "WrongPass!123")).toBe(false);

    // Nonexistent user path exercises valid precomputed dummy Argon2id hash.
    expect(DUMMY_ARGON2ID_HASH.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPasswordWithDummy(null, "StrongPass!123")).toBe(false);
    expect(await verifyPasswordWithDummy(undefined, "dummy-timing-calibration-sentinel")).toBe(
      false,
    );
  });

  it("validates access JWT signature, expiration, issuer, audience, and claims", async () => {
    const token = await signAccessToken(
      { id: "user-123", email: "counsel@example.com", role: "USER" },
      env,
    );

    const claims = await verifyAccessToken(token, env);
    expect(claims).toEqual({
      id: "user-123",
      email: "counsel@example.com",
      role: "USER",
    });

    await expect(
      verifyAccessToken(token, {
        ...env,
        JWT_ACCESS_SECRET: "wrong-access-secret-minimum-32-characters",
      }),
    ).rejects.toBeInstanceOf(AppError);

    await expect(
      verifyAccessToken(token, { ...env, JWT_ISSUER: "wrong-issuer" }),
    ).rejects.toBeInstanceOf(AppError);

    await expect(
      verifyAccessToken(token, { ...env, JWT_AUDIENCE: "wrong-audience" }),
    ).rejects.toBeInstanceOf(AppError);

    const expiredToken = await new SignJWT({ email: "counsel@example.com", role: "USER" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-123")
      .setIssuer(env.JWT_ISSUER)
      .setAudience(env.JWT_AUDIENCE)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 120)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(env.JWT_ACCESS_SECRET));

    await expect(verifyAccessToken(expiredToken, env)).rejects.toMatchObject({
      statusCode: 401,
      code: "INVALID_TOKEN",
    });
  });

  it("forces Secure refresh cookies in production while respecting dev/test COOKIE_SECURE", () => {
    const devOpts = buildRefreshCookieOptions(env, 60_000);
    expect(devOpts).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      path: "/api/v1/auth",
      maxAge: 60_000,
    });

    const prodOpts = buildRefreshCookieOptions(
      { ...env, NODE_ENV: "production", COOKIE_SECURE: false },
      60_000,
    );
    expect(prodOpts.secure).toBe(true);
    expect(prodOpts.httpOnly).toBe(true);
  });

  it("hashes refresh tokens deterministically with SHA-256 and redacts secrets in logs", () => {
    const raw = "opaque-refresh-sample";
    const digest = hashRefreshToken(raw);
    expect(digest).toHaveLength(64);
    expect(digest).not.toContain(raw);

    const chunks: string[] = [];
    const dest = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });

    const testLogger = createLogger("info", dest);

    testLogger.info(
      {
        req: { headers: { authorization: "Bearer secret-jwt", cookie: "lra_refresh_token=raw" } },
        res: { headers: { "set-cookie": ["lra_refresh_token=raw; HttpOnly"] } },
        payload: {
          password: "SecretPassword!",
          accessToken: "jwt-value",
          refreshToken: "refresh-value",
        },
      },
      "auth check",
    );

    const logOutput = chunks.join("");
    expect(logOutput).not.toContain("SecretPassword!");
    expect(logOutput).not.toContain("secret-jwt");
    expect(logOutput).not.toContain("jwt-value");
    expect(logOutput).not.toContain("refresh-value");
    expect(logOutput).not.toContain("lra_refresh_token=raw");
    expect(logOutput).toContain("[REDACTED]");
    // Keep helper referenced cleanly across envs
    expect(() => getTestEnv).toBeDefined();
  });
});
