import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Logger } from "pino";
import { z } from "zod";
import type { AppEnv } from "../../config/env.js";
import { AppError } from "../../middleware/error-handler.js";

const aiValidateSuccessSchema = z.object({
  valid: z.literal(true),
  page_count: z.number().int().positive(),
  is_encrypted: z.literal(false),
  file_size_bytes: z.number().int().positive(),
});

const aiErrorPayloadSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: z.record(z.unknown()).optional(),
  }),
});

const pageExtractionRecordSchema = z.object({
  page_number: z.number().int().positive(),
  method: z.enum(["native", "ocr", "skipped_low_text"]),
  ocr_provider: z.string().nullable().default(null),
  char_count: z.number().int().nonnegative(),
  line_count: z.number().int().nonnegative().default(0),
  word_count: z.number().int().nonnegative().default(0),
  confidence: z.number().min(0).max(1).nullable().default(null),
  text: z.string(),
});

const metadataConfidenceFieldSchema = z.object({
  confidence: z.number().min(0).max(1),
  source: z.string().min(1),
});

const legalMetadataRecordSchema = z.object({
  case_title: z.string().nullable().default(null),
  court_name: z.string().nullable().default(null),
  case_number: z.string().nullable().default(null),
  neutral_citation: z.string().nullable().default(null),
  judgment_date: z.string().nullable().default(null),
  judges: z.array(z.string()).default([]),
  parties: z
    .object({
      petitioner: z.string().nullable().default(null),
      respondent: z.string().nullable().default(null),
    })
    .nullable()
    .default(null),
  statutes: z.array(z.string()).default([]),
  metadata_confidence: z.record(metadataConfidenceFieldSchema).default({}),
});

const legalChunkRecordSchema = z.object({
  chunk_index: z.number().int().nonnegative(),
  content: z.string().min(1),
  section_label: z.string().nullable().default(null),
  paragraph_start: z.number().int().nullable().default(null),
  paragraph_end: z.number().int().nullable().default(null),
  page_start: z.number().int().positive(),
  page_end: z.number().int().positive(),
  char_start: z.number().int().nonnegative(),
  char_end: z.number().int().nonnegative(),
  estimated_tokens: z.number().int().nonnegative(),
});

const aiExtractSuccessSchema = z.object({
  page_count: z.number().int().positive(),
  native_page_count: z.number().int().nonnegative(),
  ocr_page_count: z.number().int().nonnegative(),
  skipped_page_count: z.number().int().nonnegative(),
  pages: z.array(pageExtractionRecordSchema),
  metadata: legalMetadataRecordSchema,
  chunks: z.array(legalChunkRecordSchema),
});

const aiEmbedSuccessSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  model_version: z.string().min(1),
  dimensions: z.number().int().positive(),
  task_type: z.enum(["RETRIEVAL_DOCUMENT", "RETRIEVAL_QUERY"]),
  normalized_by: z.string().min(1),
  vectors: z.array(z.array(z.number().finite())),
});

const aiEmbedQuerySuccessSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  model_version: z.string().min(1),
  dimensions: z.number().int().positive(),
  task_type: z.literal("RETRIEVAL_QUERY"),
  normalized_by: z.string().min(1),
  vector: z.array(z.number().finite()),
});

const aiVerifiedCitationSchema = z.object({
  chunk_id: z.string().min(1),
  judgment_id: z.string().nullable().default(null),
  quoted_text: z.string(),
  claim: z.string().nullable().default(null),
  verified: z.boolean(),
  verification_reason: z.string().min(1),
  similarity_score: z.number().nullable().default(null),
  page_start: z.number().int().nullable().default(null),
  page_end: z.number().int().nullable().default(null),
  paragraph_start: z.number().int().nullable().default(null),
  paragraph_end: z.number().int().nullable().default(null),
});

const aiQaSuccessSchema = z.object({
  answer: z.string(),
  citations: z.array(aiVerifiedCitationSchema),
  verification_status: z.enum(["VERIFIED", "PARTIAL", "UNVERIFIED", "NO_CITATIONS"]),
  unverified_claims_detected: z.boolean(),
  provider: z.enum(["gemini", "openrouter"]),
  model: z.string().min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nullable().default(null),
      completion_tokens: z.number().int().nullable().default(null),
      total_tokens: z.number().int().nullable().default(null),
    })
    .default({ prompt_tokens: null, completion_tokens: null, total_tokens: null }),
});

export interface AiQueryEmbeddingResult {
  provider: string;
  model: string;
  modelVersion: string;
  dimensions: number;
  taskType: "RETRIEVAL_QUERY";
  normalizedBy: string;
  vector: number[];
}

export interface AiQaChunkContextInput {
  chunk_id: string;
  judgment_id: string;
  case_title: string | null;
  court_name: string | null;
  neutral_citation: string | null;
  page_start: number;
  page_end: number;
  paragraph_start: number | null;
  paragraph_end: number | null;
  section_label: string | null;
  content: string;
}

export interface AiQaConversationTurnInput {
  role: "user" | "assistant";
  content: string;
}

export type AiQaResult = z.infer<typeof aiQaSuccessSchema>;

const aiSummarizeSuccessSchema = z.object({
  judgment_id: z.string(),
  facts: z.string(),
  issues: z.array(z.string()),
  arguments: z.object({
    petitioner: z.array(z.string()),
    respondent: z.array(z.string()),
  }),
  holding: z.string(),
  ratio_decidendi: z.string(),
  cited_precedents: z.array(z.string()),
  citations: z.array(aiVerifiedCitationSchema),
  verification_status: z.enum(["VERIFIED", "PARTIAL", "UNVERIFIED", "NO_CITATIONS"]),
  unverified_claims_detected: z.boolean(),
  provider: z.string().min(1),
  model: z.string().min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nullable().default(null),
      completion_tokens: z.number().int().nullable().default(null),
      total_tokens: z.number().int().nullable().default(null),
    })
    .default({ prompt_tokens: null, completion_tokens: null, total_tokens: null }),
});

const aiCompareSuccessSchema = z.object({
  shared_issues: z.array(z.string()),
  divergences: z.array(
    z.object({
      topic: z.string(),
      analysis: z.string(),
      judgment_ids: z.array(z.string()),
    }),
  ),
  precedents_cross_cited: z.array(z.string()),
  synthesis: z.string(),
  citations: z.array(aiVerifiedCitationSchema),
  verification_status: z.enum(["VERIFIED", "PARTIAL", "UNVERIFIED", "NO_CITATIONS"]),
  unverified_claims_detected: z.boolean(),
  provider: z.string().min(1),
  model: z.string().min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nullable().default(null),
      completion_tokens: z.number().int().nullable().default(null),
      total_tokens: z.number().int().nullable().default(null),
    })
    .default({ prompt_tokens: null, completion_tokens: null, total_tokens: null }),
});

const aiExtractAnalysisSuccessSchema = z.object({
  judgment_id: z.string(),
  entities: z.array(
    z.object({
      entity_type: z.string(),
      name: z.string(),
      normalized_name: z.string().nullable().default(null),
      context_snippet: z.string().nullable().default(null),
      chunk_id: z.string().nullable().default(null),
      page_number: z.number().int().nullable().default(null),
      confidence: z.number().nullable().default(null),
      verified: z.boolean().default(false),
    }),
  ),
  timeline: z.array(
    z.object({
      event_date: z.string(),
      sort_order: z.number().int().default(0),
      title: z.string(),
      description: z.string(),
      source_quote: z.string().nullable().default(null),
      chunk_id: z.string().nullable().default(null),
      page_number: z.number().int().nullable().default(null),
      verified: z.boolean().default(false),
    }),
  ),
  verification_status: z.enum(["VERIFIED", "PARTIAL", "UNVERIFIED", "NO_CITATIONS"]),
  provider: z.string().min(1),
  model: z.string().min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nullable().default(null),
      completion_tokens: z.number().int().nullable().default(null),
      total_tokens: z.number().int().nullable().default(null),
    })
    .default({ prompt_tokens: null, completion_tokens: null, total_tokens: null }),
});

export interface AiCompareJudgmentInput {
  judgment_id: string;
  title: string | null;
  court_name: string | null;
  neutral_citation: string | null;
  chunks: AiQaChunkContextInput[];
}

export type AiSummarizeResult = z.infer<typeof aiSummarizeSuccessSchema>;
export type AiCompareResult = z.infer<typeof aiCompareSuccessSchema>;
export type AiExtractAnalysisResult = z.infer<typeof aiExtractAnalysisSuccessSchema>;

export type AiPageExtractionRecord = z.infer<typeof pageExtractionRecordSchema>;
export type AiLegalMetadataRecord = z.infer<typeof legalMetadataRecordSchema>;
export type AiLegalChunkRecord = z.infer<typeof legalChunkRecordSchema>;
export type AiExtractResult = z.infer<typeof aiExtractSuccessSchema>;

export interface AiEmbedBatchResult {
  aborted: boolean;
  provider: string;
  model: string;
  modelVersion: string;
  dimensions: number;
  taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";
  normalizedBy: string;
  vectors: number[][];
}

export interface AiPdfValidationResult {
  valid: true;
  pageCount: number;
  isEncrypted: false;
  fileSizeBytes: number;
}

export class AiIngestionError extends AppError {
  public readonly isTransient: boolean;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    isTransient: boolean,
    details?: unknown,
  ) {
    super(statusCode, code, sanitizeAiErrorMessage(message), details);
    this.name = "AiIngestionError";
    this.isTransient = isTransient;
  }
}

const PERMANENT_ERROR_CODES = new Set([
  "INVALID_PDF",
  "PDF_ENCRYPTED",
  "PDF_PAGE_LIMIT_EXCEEDED",
  "PDF_SIZE_LIMIT_EXCEEDED",
  "FILE_TOO_LARGE",
  "INVALID_FILE_TYPE",
  "NO_EXTRACTABLE_TEXT",
  "PROVIDER_QUOTA_EXCEEDED",
  "PROVIDER_CONFIG_ERROR",
  "EMBEDDING_DIMENSION_MISMATCH",
  "EMBEDDING_MODEL_MISMATCH",
  "EMBEDDING_CONFIG_MISMATCH",
  "INVALID_PROVIDER_RESPONSE",
  "PROVIDER_MODEL_UNAVAILABLE",
  "JUDGMENT_FILE_NOT_FOUND",
  "VALIDATION_ERROR",
]);

const TRANSIENT_ERROR_CODES = new Set([
  "PROVIDER_RATE_LIMITED",
  "PROVIDER_UNAVAILABLE",
  "AI_SERVICE_UNAVAILABLE",
  "AI_VALIDATION_UNAVAILABLE",
  "STORAGE_UNAVAILABLE",
  "REQUEST_TIMEOUT",
]);

export function sanitizeAiErrorMessage(raw: string): string {
  return raw
    .replace(/AIza[0-9A-Za-z\-_]{16,}/g, "[REDACTED]")
    .replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:key|token|api_key|secret)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

export function isUnrecoverableIngestionError(error: unknown): boolean {
  if (error instanceof AiIngestionError) {
    return !error.isTransient;
  }
  if (error instanceof AppError) {
    if (PERMANENT_ERROR_CODES.has(error.code)) {
      return true;
    }
    if (TRANSIENT_ERROR_CODES.has(error.code)) {
      return false;
    }
    if (error.code === "OCR_FAILED") {
      return error.statusCode < 500 || error.statusCode === 502;
    }
    return (
      error.statusCode === 400 ||
      error.statusCode === 402 ||
      error.statusCode === 403 ||
      error.statusCode === 404 ||
      error.statusCode === 413 ||
      error.statusCode === 422
    );
  }
  return false;
}

export interface JudgmentAiClient {
  validatePdf(params: {
    filePath: string;
    filename: string;
    requestId: string;
  }): Promise<AiPdfValidationResult>;
  extractAndChunkPdf(params: {
    pdfStream: Readable;
    filename: string;
    requestId: string;
    timeoutMs?: number;
  }): Promise<AiExtractResult>;
  embedChunkBatches(params: {
    texts: string[];
    inputType?: "passage" | "query";
    requestId: string;
    batchSize?: number;
    timeoutMs?: number;
    shouldAbort?: () => Promise<boolean>;
    onBatchCompleted?: (completedCount: number, totalCount: number) => Promise<void>;
  }): Promise<AiEmbedBatchResult>;
  embedQuery(params: {
    query: string;
    requestId: string;
    timeoutMs?: number;
  }): Promise<AiQueryEmbeddingResult>;
  askLegalQuestion(params: {
    question: string;
    chunks: AiQaChunkContextInput[];
    conversationHistory: AiQaConversationTurnInput[];
    requestId: string;
    timeoutMs?: number;
  }): Promise<AiQaResult>;
  summarizeJudgment(params: {
    judgmentId: string;
    title: string | null;
    chunks: AiQaChunkContextInput[];
    requestId: string;
    timeoutMs?: number;
  }): Promise<AiSummarizeResult>;
  compareJudgments(params: {
    judgments: AiCompareJudgmentInput[];
    focusQuestion?: string;
    requestId: string;
    timeoutMs?: number;
  }): Promise<AiCompareResult>;
  extractEntitiesAndTimeline(params: {
    judgmentId: string;
    title: string | null;
    chunks: AiQaChunkContextInput[];
    requestId: string;
    timeoutMs?: number;
  }): Promise<AiExtractAnalysisResult>;
}

const VALIDATION_ERROR_CODES = new Set([
  "INVALID_PDF",
  "PDF_ENCRYPTED",
  "PDF_PAGE_LIMIT_EXCEEDED",
  "PDF_SIZE_LIMIT_EXCEEDED",
]);

function classifyHttpFailure(status: number, code: string, message: string): boolean {
  if (PERMANENT_ERROR_CODES.has(code)) {
    return false;
  }
  if (TRANSIENT_ERROR_CODES.has(code)) {
    return true;
  }
  if (code === "OCR_FAILED") {
    return status === 429 || status === 503 || status === 504;
  }
  if (status === 429 || status === 503 || status === 504) {
    return true;
  }
  if (status === 402 || status === 422 || status === 413 || status === 400 || status === 500 || status === 502) {
    return false;
  }
  return message.toLowerCase().includes("timeout") || status >= 500;
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function postJsonToAiService<TSchema extends z.ZodTypeAny>({
  baseUrl,
  internalToken,
  path,
  body,
  schema,
  requestId,
  timeoutMs,
  serviceLabel,
}: {
  baseUrl: string;
  internalToken: string;
  path: string;
  body: unknown;
  schema: TSchema;
  requestId: string;
  timeoutMs: number;
  serviceLabel: string;
}): Promise<z.infer<TSchema>> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": internalToken,
        "X-Request-Id": requestId,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const isTimeout = error instanceof Error && error.name === "TimeoutError";
    throw new AiIngestionError(
      isTimeout ? 504 : 503,
      isTimeout ? "REQUEST_TIMEOUT" : "AI_SERVICE_UNAVAILABLE",
      isTimeout ? `${serviceLabel} timed out` : `${serviceLabel} is unavailable`,
      true,
    );
  }

  const rawBody = await parseJsonSafe(response);
  if (!response.ok) {
    const parsedError = aiErrorPayloadSchema.safeParse(rawBody);
    const code = parsedError.success ? parsedError.data.error.code : "PROVIDER_UNAVAILABLE";
    const message = parsedError.success
      ? parsedError.data.error.message
      : `${serviceLabel} failed with HTTP ${response.status}`;
    throw new AiIngestionError(
      response.status,
      code,
      message,
      classifyHttpFailure(response.status, code, message),
      parsedError.success ? parsedError.data.error.details : undefined,
    );
  }

  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    throw new AiIngestionError(
      502,
      "INVALID_PROVIDER_RESPONSE",
      `${serviceLabel} returned an invalid response payload`,
      false,
    );
  }
  return parsed.data;
}

export function createJudgmentAiClient({
  env,
  logger,
}: {
  env: Pick<AppEnv, "AI_SERVICE_URL" | "AI_SERVICE_INTERNAL_TOKEN"> &
    Partial<
      Pick<
        AppEnv,
        | "AI_INGEST_TIMEOUT_MS"
        | "EMBEDDING_BATCH_SIZE"
        | "EMBEDDING_DIM"
        | "EMBEDDING_MODEL"
        | "EMBEDDING_MODEL_VERSION"
        | "EMBEDDING_PROVIDER"
      >
    >;
  logger: Logger;
}): JudgmentAiClient {
  const baseUrl = env.AI_SERVICE_URL.replace(/\/+$/, "");
  const defaultIngestTimeoutMs = env.AI_INGEST_TIMEOUT_MS ?? 300_000;
  const defaultBatchSize = Math.max(1, Math.min(env.EMBEDDING_BATCH_SIZE ?? 16, 16));

  return {
    async validatePdf({ filePath, filename, requestId }) {
      const fileBlob = await fs.openAsBlob(filePath, { type: "application/pdf" });
      const formData = new FormData();
      formData.append("file", fileBlob, filename);

      let response: Response;
      try {
        response = await fetch(`${baseUrl}/internal/v1/validate-pdf`, {
          method: "POST",
          headers: {
            "X-Internal-Token": env.AI_SERVICE_INTERNAL_TOKEN,
            "X-Request-Id": requestId,
          },
          body: formData,
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        logger.warn(
          {
            requestId,
            errorName: error instanceof Error ? error.name : "UnknownError",
          },
          "AI PDF validation service request failed",
        );
        throw new AppError(
          503,
          "AI_VALIDATION_UNAVAILABLE",
          "PDF validation service is temporarily unavailable",
        );
      }

      const rawBody = await parseJsonSafe(response);

      if (response.ok) {
        const parsed = aiValidateSuccessSchema.safeParse(rawBody);
        if (!parsed.success) {
          logger.error({ requestId }, "Unexpected response shape from AI validate-pdf endpoint");
          throw new AppError(
            503,
            "AI_VALIDATION_UNAVAILABLE",
            "PDF validation service returned an invalid response",
          );
        }
        return {
          valid: true,
          pageCount: parsed.data.page_count,
          isEncrypted: false,
          fileSizeBytes: parsed.data.file_size_bytes,
        };
      }

      const parsedError = aiErrorPayloadSchema.safeParse(rawBody);
      if (
        (response.status === 413 || response.status === 422) &&
        parsedError.success &&
        VALIDATION_ERROR_CODES.has(parsedError.data.error.code)
      ) {
        throw new AppError(
          response.status,
          parsedError.data.error.code,
          parsedError.data.error.message,
          parsedError.data.error.details,
        );
      }

      logger.error(
        {
          requestId,
          upstreamStatus: response.status,
        },
        "AI PDF validation service rejected request unexpectedly",
      );
      throw new AppError(
        503,
        "AI_VALIDATION_UNAVAILABLE",
        "PDF validation service is temporarily unavailable",
      );
    },

    async extractAndChunkPdf({ pdfStream, filename, requestId, timeoutMs }) {
      const tempDir = path.join(os.tmpdir(), "lra-worker-pdfs");
      await fs.promises.mkdir(tempDir, { recursive: true });
      const tempPath = path.join(tempDir, `${crypto.randomUUID()}.pdf`);

      try {
        await pipeline(pdfStream, fs.createWriteStream(tempPath));
        const fileBlob = await fs.openAsBlob(tempPath, { type: "application/pdf" });
        const formData = new FormData();
        formData.append("file", fileBlob, filename);

        let response: Response;
        try {
          response = await fetch(`${baseUrl}/internal/v1/ingest/extract`, {
            method: "POST",
            headers: {
              "X-Internal-Token": env.AI_SERVICE_INTERNAL_TOKEN,
              "X-Request-Id": requestId,
            },
            body: formData,
            signal: AbortSignal.timeout(timeoutMs ?? defaultIngestTimeoutMs),
          });
        } catch (error) {
          const isTimeout = error instanceof Error && error.name === "TimeoutError";
          logger.warn(
            {
              requestId,
              errorName: error instanceof Error ? error.name : "UnknownError",
            },
            "AI ingest/extract request failed",
          );
          throw new AiIngestionError(
            isTimeout ? 504 : 503,
            isTimeout ? "REQUEST_TIMEOUT" : "AI_SERVICE_UNAVAILABLE",
            isTimeout
              ? "AI extraction service timed out while processing PDF"
              : "AI extraction service is temporarily unavailable",
            true,
          );
        }

        const rawBody = await parseJsonSafe(response);
        if (response.ok) {
          const parsed = aiExtractSuccessSchema.safeParse(rawBody);
          if (!parsed.success) {
            logger.error({ requestId }, "Invalid response shape from AI ingest/extract");
            throw new AiIngestionError(
              502,
              "INVALID_PROVIDER_RESPONSE",
              "AI extraction service returned an invalid payload",
              false,
            );
          }
          return parsed.data;
        }

        const parsedError = aiErrorPayloadSchema.safeParse(rawBody);
        const code = parsedError.success ? parsedError.data.error.code : "AI_SERVICE_UNAVAILABLE";
        const message = parsedError.success
          ? parsedError.data.error.message
          : `AI extraction failed with HTTP ${response.status}`;
        const isTransient = parsedError.success
          ? classifyHttpFailure(response.status, code, message)
          : response.status === 429 || response.status === 503 || response.status === 504;

        throw new AiIngestionError(
          response.status,
          code,
          message,
          isTransient,
          parsedError.success ? parsedError.data.error.details : undefined,
        );
      } finally {
        await fs.promises.unlink(tempPath).catch(() => undefined);
      }
    },

    async embedChunkBatches({
      texts,
      inputType = "passage",
      requestId,
      batchSize,
      timeoutMs,
      shouldAbort,
      onBatchCompleted,
    }) {
      if (texts.length === 0) {
        throw new AiIngestionError(
          422,
          "NO_EXTRACTABLE_TEXT",
          "PDF extraction yielded zero text chunks to embed",
          false,
        );
      }

      const cappedBatchSize = Math.max(1, Math.min(batchSize ?? defaultBatchSize, 16));
      const allVectors: number[][] = [];
      let meta: Omit<AiEmbedBatchResult, "aborted" | "vectors"> | null = null;

      for (let offset = 0; offset < texts.length; offset += cappedBatchSize) {
        if (shouldAbort && (await shouldAbort())) {
          return {
            aborted: true,
            provider: meta?.provider ?? "gemini",
            model: meta?.model ?? "",
            modelVersion: meta?.modelVersion ?? "",
            dimensions: meta?.dimensions ?? 0,
            taskType: meta?.taskType ?? (inputType === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT"),
            normalizedBy: meta?.normalizedBy ?? "adapter_l2",
            vectors: [],
          };
        }

        const batchTexts = texts.slice(offset, offset + cappedBatchSize);
        let response: Response;
        try {
          response = await fetch(`${baseUrl}/internal/v1/embeddings`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Internal-Token": env.AI_SERVICE_INTERNAL_TOKEN,
              "X-Request-Id": requestId,
            },
            body: JSON.stringify({ texts: batchTexts, input_type: inputType }),
            signal: AbortSignal.timeout(timeoutMs ?? 60_000),
          });
        } catch (error) {
          const isTimeout = error instanceof Error && error.name === "TimeoutError";
          logger.warn(
            {
              requestId,
              batchOffset: offset,
              errorName: error instanceof Error ? error.name : "UnknownError",
            },
            "AI embeddings request failed",
          );
          throw new AiIngestionError(
            isTimeout ? 504 : 503,
            isTimeout ? "REQUEST_TIMEOUT" : "AI_SERVICE_UNAVAILABLE",
            isTimeout
              ? "AI embedding service timed out"
              : "AI embedding service is temporarily unavailable",
            true,
          );
        }

        const rawBody = await parseJsonSafe(response);
        if (!response.ok) {
          const parsedError = aiErrorPayloadSchema.safeParse(rawBody);
          const code = parsedError.success
            ? parsedError.data.error.code
            : response.status === 402
              ? "PROVIDER_QUOTA_EXCEEDED"
              : response.status === 429
                ? "PROVIDER_RATE_LIMITED"
                : "PROVIDER_UNAVAILABLE";
          const message = parsedError.success
            ? parsedError.data.error.message
            : `Embedding request failed with HTTP ${response.status}`;
          const isTransient = classifyHttpFailure(response.status, code, message);

          throw new AiIngestionError(
            response.status,
            code,
            message,
            isTransient,
            parsedError.success ? parsedError.data.error.details : undefined,
          );
        }

        const parsed = aiEmbedSuccessSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new AiIngestionError(
            502,
            "INVALID_PROVIDER_RESPONSE",
            "AI embedding service returned a malformed payload",
            false,
          );
        }

        const batchData = parsed.data;
        if (batchData.vectors.length !== batchTexts.length) {
          throw new AiIngestionError(
            502,
            "INVALID_PROVIDER_RESPONSE",
            `Expected ${batchTexts.length} embedding vectors, got ${batchData.vectors.length}`,
            false,
          );
        }

        if (env.EMBEDDING_DIM !== undefined && batchData.dimensions !== env.EMBEDDING_DIM) {
          throw new AiIngestionError(
            422,
            "EMBEDDING_DIMENSION_MISMATCH",
            `Expected embedding dimension ${env.EMBEDDING_DIM}, got ${batchData.dimensions}`,
            false,
          );
        }
        if (
          (env.EMBEDDING_PROVIDER !== undefined && batchData.provider !== env.EMBEDDING_PROVIDER) ||
          (env.EMBEDDING_MODEL !== undefined && batchData.model !== env.EMBEDDING_MODEL) ||
          (env.EMBEDDING_MODEL_VERSION !== undefined &&
            batchData.model_version !== env.EMBEDDING_MODEL_VERSION)
        ) {
          throw new AiIngestionError(
            422,
            "EMBEDDING_MODEL_MISMATCH",
            `Expected ${env.EMBEDDING_PROVIDER ?? "*"}/${env.EMBEDDING_MODEL ?? "*"}@${env.EMBEDDING_MODEL_VERSION ?? "*"}, got ${batchData.provider}/${batchData.model}@${batchData.model_version}`,
            false,
          );
        }

        if (!meta) {
          meta = {
            provider: batchData.provider,
            model: batchData.model,
            modelVersion: batchData.model_version,
            dimensions: batchData.dimensions,
            taskType: batchData.task_type,
            normalizedBy: batchData.normalized_by,
          };
        } else if (
          batchData.provider !== meta.provider ||
          batchData.model !== meta.model ||
          batchData.model_version !== meta.modelVersion ||
          batchData.dimensions !== meta.dimensions
        ) {
          throw new AiIngestionError(
            422,
            "EMBEDDING_MODEL_MISMATCH",
            "Embedding provider metadata changed unexpectedly between batches",
            false,
          );
        }

        for (const vector of batchData.vectors) {
          if (vector.length !== meta.dimensions) {
            throw new AiIngestionError(
              422,
              "EMBEDDING_DIMENSION_MISMATCH",
              `Expected embedding dimension ${meta.dimensions}, got ${vector.length}`,
              false,
            );
          }
          allVectors.push(vector);
        }

        if (onBatchCompleted) {
          await onBatchCompleted(allVectors.length, texts.length);
        }
      }

      if (!meta) {
        throw new AiIngestionError(
          502,
          "INVALID_PROVIDER_RESPONSE",
          "Embedding response metadata missing",
          false,
        );
      }

      return {
        aborted: false,
        ...meta,
        vectors: allVectors,
      };
    },

    async embedQuery({ query, requestId, timeoutMs }) {
      let response: Response;
      try {
        response = await fetch(`${baseUrl}/internal/v1/embed-query`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Token": env.AI_SERVICE_INTERNAL_TOKEN,
            "X-Request-Id": requestId,
          },
          body: JSON.stringify({ query }),
          signal: AbortSignal.timeout(timeoutMs ?? 30_000),
        });
      } catch (error) {
        const isTimeout = error instanceof Error && error.name === "TimeoutError";
        throw new AiIngestionError(
          isTimeout ? 504 : 503,
          isTimeout ? "REQUEST_TIMEOUT" : "AI_SERVICE_UNAVAILABLE",
          isTimeout ? "Query embedding service timed out" : "Query embedding service is unavailable",
          true,
        );
      }

      const rawBody = await parseJsonSafe(response);
      if (!response.ok) {
        const parsedError = aiErrorPayloadSchema.safeParse(rawBody);
        const code = parsedError.success ? parsedError.data.error.code : "PROVIDER_UNAVAILABLE";
        const message = parsedError.success
          ? parsedError.data.error.message
          : `Query embedding failed with HTTP ${response.status}`;
        throw new AiIngestionError(
          response.status,
          code,
          message,
          classifyHttpFailure(response.status, code, message),
          parsedError.success ? parsedError.data.error.details : undefined,
        );
      }

      const parsed = aiEmbedQuerySuccessSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new AiIngestionError(
          502,
          "INVALID_PROVIDER_RESPONSE",
          "AI embed-query endpoint returned malformed payload",
          false,
        );
      }

      const data = parsed.data;
      if (
        (env.EMBEDDING_DIM !== undefined && data.dimensions !== env.EMBEDDING_DIM) ||
        data.vector.length !== data.dimensions
      ) {
        throw new AiIngestionError(
          422,
          "EMBEDDING_DIMENSION_MISMATCH",
          `Query embedding dimension mismatch: expected ${env.EMBEDDING_DIM ?? data.dimensions}, got ${data.vector.length}`,
          false,
        );
      }
      if (
        (env.EMBEDDING_PROVIDER !== undefined && data.provider !== env.EMBEDDING_PROVIDER) ||
        (env.EMBEDDING_MODEL !== undefined && data.model !== env.EMBEDDING_MODEL) ||
        (env.EMBEDDING_MODEL_VERSION !== undefined &&
          data.model_version !== env.EMBEDDING_MODEL_VERSION)
      ) {
        throw new AiIngestionError(
          422,
          "EMBEDDING_MODEL_MISMATCH",
          `Query embedding model mismatch: ${data.provider}/${data.model}@${data.model_version}`,
          false,
        );
      }

      return {
        provider: data.provider,
        model: data.model,
        modelVersion: data.model_version,
        dimensions: data.dimensions,
        taskType: data.task_type,
        normalizedBy: data.normalized_by,
        vector: data.vector,
      };
    },

    async askLegalQuestion({ question, chunks, conversationHistory, requestId, timeoutMs }) {
      let response: Response;
      try {
        response = await fetch(`${baseUrl}/internal/v1/qa`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Token": env.AI_SERVICE_INTERNAL_TOKEN,
            "X-Request-Id": requestId,
          },
          body: JSON.stringify({
            question,
            chunks,
            conversation_history: conversationHistory,
          }),
          signal: AbortSignal.timeout(timeoutMs ?? 90_000),
        });
      } catch (error) {
        const isTimeout = error instanceof Error && error.name === "TimeoutError";
        throw new AiIngestionError(
          isTimeout ? 504 : 503,
          isTimeout ? "REQUEST_TIMEOUT" : "AI_SERVICE_UNAVAILABLE",
          isTimeout ? "Legal Q&A AI service timed out" : "Legal Q&A AI service is unavailable",
          true,
        );
      }

      const rawBody = await parseJsonSafe(response);
      if (!response.ok) {
        const parsedError = aiErrorPayloadSchema.safeParse(rawBody);
        const code = parsedError.success ? parsedError.data.error.code : "PROVIDER_UNAVAILABLE";
        const message = parsedError.success
          ? parsedError.data.error.message
          : `Legal Q&A failed with HTTP ${response.status}`;
        throw new AiIngestionError(
          response.status,
          code,
          message,
          classifyHttpFailure(response.status, code, message),
          parsedError.success ? parsedError.data.error.details : undefined,
        );
      }

      const parsed = aiQaSuccessSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new AiIngestionError(
          502,
          "INVALID_PROVIDER_RESPONSE",
          "AI legal Q&A service returned an invalid response payload",
          false,
        );
      }

      return parsed.data;
    },

    async summarizeJudgment({ judgmentId, title, chunks, requestId, timeoutMs }) {
      return postJsonToAiService({
        baseUrl,
        internalToken: env.AI_SERVICE_INTERNAL_TOKEN,
        path: "/internal/v1/summarize",
        body: { judgment_id: judgmentId, title, chunks },
        schema: aiSummarizeSuccessSchema,
        requestId,
        timeoutMs: timeoutMs ?? 90_000,
        serviceLabel: "Legal summarization AI service",
      });
    },

    async compareJudgments({ judgments, focusQuestion, requestId, timeoutMs }) {
      return postJsonToAiService({
        baseUrl,
        internalToken: env.AI_SERVICE_INTERNAL_TOKEN,
        path: "/internal/v1/compare",
        body: {
          judgments,
          ...(focusQuestion ? { focus_question: focusQuestion } : {}),
        },
        schema: aiCompareSuccessSchema,
        requestId,
        timeoutMs: timeoutMs ?? 90_000,
        serviceLabel: "Judgment comparison AI service",
      });
    },

    async extractEntitiesAndTimeline({ judgmentId, title, chunks, requestId, timeoutMs }) {
      return postJsonToAiService({
        baseUrl,
        internalToken: env.AI_SERVICE_INTERNAL_TOKEN,
        path: "/internal/v1/extract-entities-timeline",
        body: { judgment_id: judgmentId, title, chunks },
        schema: aiExtractAnalysisSuccessSchema,
        requestId,
        timeoutMs: timeoutMs ?? 90_000,
        serviceLabel: "Legal entity and timeline AI service",
      });
    },
  };
}
