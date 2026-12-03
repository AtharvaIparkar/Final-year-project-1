import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseEnv } from "../src/config/env.js";
import { createLogger } from "../src/lib/logger.js";
import { createErrorHandler, notFoundHandler } from "../src/middleware/error-handler.js";
import { requestIdMiddleware, resolveRequestId } from "../src/middleware/request-id.js";
import { validateRequest } from "../src/middleware/validate.js";

const VALID_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://postgres:pass@localhost:5432/db",
  REDIS_URL: "redis://localhost:6380",
  JWT_ACCESS_SECRET: "a".repeat(32),
  JWT_REFRESH_SECRET: "b".repeat(32),
  COOKIE_SECURE: "false",
  CORS_ORIGIN: "http://localhost:5173",
  S3_ENDPOINT: "http://localhost:9002",
  S3_BUCKET: "legal-judgments",
  S3_ACCESS_KEY: "key",
  S3_SECRET_KEY: "secret",
  AI_SERVICE_URL: "http://localhost:8000",
  AI_SERVICE_INTERNAL_TOKEN: "internal-token",
};

describe("Backend Config & Middleware Unit Tests", () => {
  it("parses valid environment and interprets COOKIE_SECURE='false' accurately", () => {
    const parsed = parseEnv(VALID_ENV);
    expect(parsed.COOKIE_SECURE).toBe(false);
    expect(parsed.TRUST_PROXY).toBe(false);
    expect(parsed.BACKEND_PORT).toBe(4000);
    expect(parsed.MAX_UPLOAD_MB).toBe(50);
    expect(parsed.MAX_PDF_PAGES).toBe(500);
    expect(parsed.EMBEDDING_PROVIDER).toBe("gemini");
    expect(parsed.EMBEDDING_MODEL).toBe("gemini-embedding-001");
    expect(parsed.EMBEDDING_MODEL_VERSION).toBe("001");
    expect(parsed.EMBEDDING_DIM).toBe(768);
  });

  it("validates Phase 2 upload caps and EMBEDDING_DIM (1..2000 range)", () => {
    expect(() => parseEnv({ ...VALID_ENV, MAX_UPLOAD_MB: "0" })).toThrow(/MAX_UPLOAD_MB/);
    expect(() => parseEnv({ ...VALID_ENV, MAX_PDF_PAGES: "2500" })).toThrow(/MAX_PDF_PAGES/);
    expect(() => parseEnv({ ...VALID_ENV, EMBEDDING_DIM: "0" })).toThrow(/EMBEDDING_DIM/);
    expect(() => parseEnv({ ...VALID_ENV, EMBEDDING_DIM: "3072" })).toThrow(/EMBEDDING_DIM/);
    expect(() => parseEnv({ ...VALID_ENV, EMBEDDING_PROVIDER: "huggingface" })).toThrow(
      /EMBEDDING_PROVIDER/,
    );
  });

  it("fails fast on missing required env or short JWT secret", () => {
    const missingDb = { ...VALID_ENV };
    delete missingDb["DATABASE_URL"];
    expect(() => parseEnv(missingDb)).toThrow(/Invalid backend environment configuration/);

    const shortSecret = { ...VALID_ENV, JWT_ACCESS_SECRET: "too-short" };
    expect(() => parseEnv(shortSecret)).toThrow(/JWT_ACCESS_SECRET/);
  });

  it("validates X-Request-Id and replaces malformed values", () => {
    expect(resolveRequestId("req-valid_1.2")).toBe("req-valid_1.2");
    const generated = resolveRequestId("bad header\r\n");
    expect(generated).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("formats validation errors, 404s, malformed JSON, and redacts 500 internals", async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.use(express.json());

    app.post(
      "/echo",
      validateRequest({ body: z.object({ title: z.string().min(3) }) }),
      (req, res) => res.json({ title: req.body.title }),
    );
    app.get("/boom", () => {
      throw new Error("Sensitive database password=supersecret");
    });

    app.use(notFoundHandler);
    app.use(createErrorHandler(createLogger("silent")));

    const badValidation = await request(app)
      .post("/echo")
      .set("X-Request-Id", "unit-val-1")
      .send({ title: "ab" });
    expect(badValidation.status).toBe(400);
    expect(badValidation.headers["x-request-id"]).toBe("unit-val-1");
    expect(badValidation.body.error.code).toBe("VALIDATION_ERROR");
    expect(badValidation.body.error.requestId).toBe("unit-val-1");

    const badJson = await request(app)
      .post("/echo")
      .set("Content-Type", "application/json")
      .send("{invalid-json");
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.code).toBe("INVALID_JSON");

    const notFound = await request(app).get("/missing-route");
    expect(notFound.status).toBe(404);
    expect(notFound.body.error.code).toBe("NOT_FOUND");

    const boom = await request(app).get("/boom");
    expect(boom.status).toBe(500);
    expect(boom.body.error.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(boom.body)).not.toContain("supersecret");
  });
});
