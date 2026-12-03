import { z } from "zod";

const booleanString = (defaultVal: "true" | "false") =>
  z
    .enum(["true", "false"])
    .default(defaultVal)
    .transform((v) => v === "true");

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  BACKEND_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),

  JWT_ACCESS_SECRET: z
    .string()
    .min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  JWT_REFRESH_SECRET: z
    .string()
    .min(32, "JWT_REFRESH_SECRET must be at least 32 characters"),
  JWT_ACCESS_TTL: z.string().min(1).default("15m"),
  JWT_REFRESH_TTL: z.string().min(1).default("7d"),
  JWT_ISSUER: z.string().min(1).default("legal-research-assistant"),
  JWT_AUDIENCE: z.string().min(1).default("legal-research-web"),

  COOKIE_SECURE: booleanString("false"),
  TRUST_PROXY: booleanString("false"),
  CORS_ORIGIN: z.string().min(1, "CORS_ORIGIN is required"),

  S3_ENDPOINT: z.string().url("S3_ENDPOINT must be a valid URL"),
  S3_REGION: z.string().min(1).default("us-east-1"),
  S3_BUCKET: z.string().min(1, "S3_BUCKET is required"),
  S3_ACCESS_KEY: z.string().min(1, "S3_ACCESS_KEY is required"),
  S3_SECRET_KEY: z.string().min(1, "S3_SECRET_KEY is required"),

  AI_SERVICE_URL: z.string().url("AI_SERVICE_URL must be a valid URL"),
  AI_SERVICE_INTERNAL_TOKEN: z
    .string()
    .min(1, "AI_SERVICE_INTERNAL_TOKEN is required"),

  MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(200).default(50),
  MAX_PDF_PAGES: z.coerce.number().int().min(1).max(2000).default(500),
  AI_INGEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(300_000),
  OUTBOX_RELAY_INTERVAL_MS: z.coerce.number().int().min(250).max(60_000).default(5_000),
  EMBEDDING_PROVIDER: z.enum(["gemini"]).default("gemini"),
  EMBEDDING_MODEL: z.string().min(1).default("gemini-embedding-001"),
  EMBEDDING_MODEL_VERSION: z.string().min(1).default("001"),
  EMBEDDING_DIM: z.coerce.number().int().min(1).max(2000).default(768),
  EMBEDDING_BATCH_SIZE: z.coerce.number().int().min(1).max(16).default(16),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().optional(),
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().optional(),
});

export type AppEnv = z.infer<typeof envSchema>;

export function parseEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const errors = result.error.flatten().fieldErrors;
    throw new Error(`Invalid backend environment configuration: ${JSON.stringify(errors)}`);
  }
  return result.data;
}
