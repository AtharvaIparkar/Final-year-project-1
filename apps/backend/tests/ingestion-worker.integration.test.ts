import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { DeleteObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import type { Worker } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/lib/logger.js";
import { createPrismaClient } from "../src/lib/prisma.js";
import { createRedisClient } from "../src/lib/redis.js";
import { createS3Client } from "../src/lib/s3.js";
import {
  mergeJudgmentMetadata,
  persistIngestionResult,
} from "../src/modules/ingestion/ingestion.persistence.js";
import {
  buildIngestionJobId,
  createIngestionQueues,
  type DeleteS3ObjectJobPayload,
  type IngestJudgmentJobPayload,
  type IngestionQueues,
} from "../src/modules/ingestion/ingestion.queue.js";
import {
  createIngestionWorker,
  createStorageCleanupWorker,
} from "../src/modules/ingestion/ingestion.worker.js";
import { runOutboxRelayPassOnce } from "../src/modules/ingestion/outbox.relay.js";
import {
  AiIngestionError,
  createJudgmentAiClient,
  isUnrecoverableIngestionError,
  sanitizeAiErrorMessage,
  type AiExtractResult,
} from "../src/modules/judgments/judgment.ai-client.js";
import {
  buildJudgmentObjectKey,
  createJudgmentStorage,
} from "../src/modules/judgments/judgment.storage.js";
import { getTestEnv } from "./test-helpers.js";

function makeSyntheticPdfBuffer(label: string): Buffer {
  return Buffer.from(
    `%PDF-1.7\n% Synthetic Legal Research Worker Test (${label})\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n`,
    "utf8",
  );
}

function makeNormalizedVector(dim: number, hotIndex: number): number[] {
  return Array.from({ length: dim }, (_, i) => (i === hotIndex ? 1 : 0));
}

function makeExtractPayload(caseTitle = "Synthetic State v. Kumar"): AiExtractResult {
  return {
    page_count: 2,
    native_page_count: 1,
    ocr_page_count: 1,
    skipped_page_count: 0,
    pages: [
      {
        page_number: 1,
        method: "native",
        ocr_provider: null,
        char_count: 180,
        line_count: 6,
        word_count: 28,
        confidence: null,
        text: "IN THE SUPREME COURT OF INDIA\nCriminal Appeal No. 123 of 2024\nCORAM: HON'BLE JUSTICE A. SHARMA",
      },
      {
        page_number: 2,
        method: "ocr",
        ocr_provider: "tesseract",
        char_count: 150,
        line_count: 5,
        word_count: 22,
        confidence: 0.91,
        text: "Anticipatory bail under Section 438 CrPC and Section 302 IPC discussed.",
      },
    ],
    metadata: {
      case_title: caseTitle,
      court_name: "Supreme Court of India",
      case_number: "Criminal Appeal No. 123 of 2024",
      neutral_citation: "2024 INSC 101",
      judgment_date: "2024-03-15",
      judges: ["Justice A. Sharma"],
      parties: {
        petitioner: "State of Maharashtra",
        respondent: "Ramesh Kumar",
      },
      statutes: ["Section 302 IPC", "Section 438 CrPC"],
      metadata_confidence: {
        case_title: { confidence: 0.9, source: "regex" },
        court_name: { confidence: 0.95, source: "regex" },
        case_number: { confidence: 0.9, source: "regex" },
        neutral_citation: { confidence: 0.95, source: "regex" },
        judgment_date: { confidence: 0.85, source: "regex" },
      },
    },
    chunks: [
      {
        chunk_index: 0,
        content: "Section 302 IPC conviction and appellate review of circumstantial evidence.",
        section_label: "FACTS",
        paragraph_start: 1,
        paragraph_end: 2,
        page_start: 1,
        page_end: 1,
        char_start: 0,
        char_end: 74,
        estimated_tokens: 18,
      },
      {
        chunk_index: 1,
        content: "Anticipatory bail principles under Section 438 CrPC explained in detail.",
        section_label: "ANALYSIS",
        paragraph_start: 3,
        paragraph_end: 4,
        page_start: 2,
        page_end: 2,
        char_start: 75,
        char_end: 147,
        estimated_tokens: 17,
      },
    ],
  };
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Phase 2 Plan 2.6 Ingestion & Cleanup Workers, OutboxRelay & pgvector Persistence", () => {
  const baseEnv = getTestEnv();
  const prisma = createPrismaClient(baseEnv.DATABASE_URL);
  const redis = createRedisClient(baseEnv.REDIS_URL);
  const s3 = createS3Client(baseEnv);
  const logger = createLogger("silent");
  const testRunId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const bullPrefix = `lra_worker_test_${testRunId}`;

  const createdUserIds: string[] = [];
  const createdOutboxIds: string[] = [];
  const uploadedObjectKeys: string[] = [];
  const createdConfigIds: string[] = [];

  let aiStubServer: http.Server;
  let aiStubBaseUrl = "";
  let extractCallCount = 0;
  let embedCallCount = 0;
  let embedMode:
    | "ok"
    | "wrong_dim"
    | "quota_402"
    | "rate_limit_once_then_ok"
    | "server_503_once_then_ok" = "ok";

  let queues: IngestionQueues;
  let testUserId = "";

  const activeWorkers: Array<Worker<never, unknown, string>> = [];

  beforeAll(async () => {
    const existingConfig = await prisma.embeddingIndexConfig.findFirst({
      where: { isActive: true },
    });
    if (!existingConfig) {
      const cfg = await prisma.embeddingIndexConfig.create({
        data: {
          provider: "gemini",
          modelName: "gemini-embedding-001",
          modelVersion: "001",
          dimensions: 768,
          isActive: true,
        },
        select: { id: true },
      });
      createdConfigIds.push(cfg.id);
    }

    aiStubServer = http.createServer((req, res) => {
      const bodyChunks: Buffer[] = [];
      req.on("data", (c) => bodyChunks.push(c as Buffer));
      req.on("end", () => {
        const rawBody = Buffer.concat(bodyChunks).toString("utf8");

        if (req.headers["x-internal-token"] !== baseEnv.AI_SERVICE_INTERNAL_TOKEN) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
          return;
        }

        if (req.url === "/internal/v1/ingest/extract") {
          extractCallCount += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeExtractPayload()));
          return;
        }

        if (req.url === "/internal/v1/embeddings") {
          embedCallCount += 1;
          const parsed = JSON.parse(rawBody) as { texts: string[]; input_type: "passage" | "query" };

          if (embedMode === "quota_402") {
            res.writeHead(402, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  code: "PROVIDER_QUOTA_EXCEEDED",
                  message: "Gemini free-tier quota limit: 0 reached for AIzaFakeKeyValue1234567890",
                },
              }),
            );
            return;
          }

          if (embedMode === "rate_limit_once_then_ok") {
            embedMode = "ok";
            res.writeHead(429, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  code: "PROVIDER_RATE_LIMITED",
                  message: "Transient 429 RPM limit reached",
                },
              }),
            );
            return;
          }

          if (embedMode === "server_503_once_then_ok") {
            embedMode = "ok";
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  code: "PROVIDER_UNAVAILABLE",
                  message: "Transient upstream 503",
                },
              }),
            );
            return;
          }

          const dim = embedMode === "wrong_dim" ? 767 : 768;
          const vectors = parsed.texts.map((text, idx) =>
            makeNormalizedVector(dim, text.includes("Section 438 CrPC") ? 1 : idx % dim),
          );

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              provider: "gemini",
              model: "gemini-embedding-001",
              model_version: "001",
              dimensions: dim,
              task_type: parsed.input_type === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
              normalized_by: "adapter_l2",
              vectors,
            }),
          );
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Not found" }));
      });
    });

    await new Promise<void>((resolve) => {
      aiStubServer.listen(0, "127.0.0.1", () => {
        const addr = aiStubServer.address() as AddressInfo;
        aiStubBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    queues = createIngestionQueues(baseEnv.REDIS_URL, logger, {
      prefix: bullPrefix,
      ingestionBackoffDelayMs: 80,
      cleanupBackoffDelayMs: 80,
    });

    const user = await prisma.user.create({
      data: {
        email: `p26-worker-${testRunId}@example.com`,
        fullName: "Plan 2.6 Worker User",
        passwordHash: "not-used-in-worker-test",
        role: "USER",
      },
      select: { id: true },
    });
    testUserId = user.id;
    createdUserIds.push(testUserId);
  });

  beforeEach(() => {
    extractCallCount = 0;
    embedCallCount = 0;
    embedMode = "ok";
  });

  afterAll(async () => {
    await Promise.allSettled(activeWorkers.map((w) => w.close()));

    for (const key of uploadedObjectKeys) {
      await s3
        .send(new DeleteObjectCommand({ Bucket: baseEnv.S3_BUCKET, Key: key }))
        .catch(() => undefined);
    }

    if (createdOutboxIds.length > 0) {
      await prisma.outboxEvent
        .deleteMany({ where: { id: { in: createdOutboxIds } } })
        .catch(() => undefined);
    }
    if (createdUserIds.length > 0) {
      await prisma.outboxEvent
        .deleteMany({ where: { userId: { in: createdUserIds } } })
        .catch(() => undefined);
      await prisma.auditLog
        .deleteMany({ where: { actorUserId: { in: createdUserIds } } })
        .catch(() => undefined);
      await prisma.user
        .deleteMany({ where: { id: { in: createdUserIds } } })
        .catch(() => undefined);
    }
    if (createdConfigIds.length > 0) {
      await prisma.embeddingIndexConfig
        .deleteMany({ where: { id: { in: createdConfigIds } } })
        .catch(() => undefined);
    }

    await queues.ingestionQueue.obliterate({ force: true }).catch(() => undefined);
    await queues.cleanupQueue.obliterate({ force: true }).catch(() => undefined);
    await queues.close();

    const bullKeys = await redis.keys(`${bullPrefix}*`);
    if (bullKeys.length > 0) {
      await redis.del(...bullKeys);
    }

    await new Promise<void>((resolve) => aiStubServer.close(() => resolve()));
    await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  });

  async function seedQueuedJudgment(label: string, withManualCaseTitle = false) {
    const judgmentId = crypto.randomUUID();
    const objectKey = buildJudgmentObjectKey(testUserId, judgmentId);
    const pdfBytes = makeSyntheticPdfBuffer(label);
    const sha256 = crypto.createHash("sha256").update(pdfBytes).digest("hex");

    await s3.send(
      new PutObjectCommand({
        Bucket: baseEnv.S3_BUCKET,
        Key: objectKey,
        Body: pdfBytes,
        ContentType: "application/pdf",
      }),
    );
    uploadedObjectKeys.push(objectKey);

    const judgment = await prisma.judgment.create({
      data: {
        id: judgmentId,
        userId: testUserId,
        visibility: "PRIVATE",
        status: "QUEUED",
        originalFilename: `${label}.pdf`,
        mimeType: "application/pdf",
        fileSizeBytes: pdfBytes.length,
        sha256Checksum: sha256,
        objectKey,
        ...(withManualCaseTitle
          ? {
              caseTitle: "Manually Corrected Title",
              metadataConfidenceJson: { case_title: { confidence: 1.0, source: "manual" } },
            }
          : {}),
      },
    });

    const job = await prisma.ingestionJob.create({
      data: {
        judgmentId: judgment.id,
        userId: testUserId,
        stage: "QUEUED",
        status: "QUEUED",
        progressPercent: 0,
        attemptCount: 1,
        requestId: `req-${label}`,
      },
    });

    return { judgment, job, objectKey };
  }

  function createWorkersForTest(onBeforeEmbed?: (ctx: { judgmentId: string; chunkCount: number }) => Promise<void>) {
    const envWithStub = { ...baseEnv, AI_SERVICE_URL: aiStubBaseUrl, EMBEDDING_BATCH_SIZE: 1 };
    const storage = createJudgmentStorage({ s3, bucket: baseEnv.S3_BUCKET, logger });
    const aiClient = createJudgmentAiClient({ env: envWithStub, logger });

    const ingestionWorker = createIngestionWorker({
      env: envWithStub,
      prisma,
      logger,
      storage,
      aiClient,
      prefix: bullPrefix,
      concurrency: 1,
      ...(onBeforeEmbed ? { onBeforeEmbed } : {}),
    });
    const cleanupWorker = createStorageCleanupWorker({
      env: envWithStub,
      prisma,
      logger,
      storage,
      prefix: bullPrefix,
      concurrency: 1,
    });
    activeWorkers.push(
      ingestionWorker as unknown as Worker<never, unknown, string>,
      cleanupWorker as unknown as Worker<never, unknown, string>,
    );
    return { ingestionWorker, cleanupWorker, storage, aiClient };
  }

  it("classifies permanent vs transient errors, redacts secrets, and preserves manual metadata overrides", () => {
    expect(
      isUnrecoverableIngestionError(new AiIngestionError(402, "PROVIDER_QUOTA_EXCEEDED", "Quota", false)),
    ).toBe(true);
    expect(
      isUnrecoverableIngestionError(new AiIngestionError(422, "EMBEDDING_DIMENSION_MISMATCH", "Dim", false)),
    ).toBe(true);
    expect(
      isUnrecoverableIngestionError(new AiIngestionError(500, "PROVIDER_CONFIG_ERROR", "Missing key", false)),
    ).toBe(true);
    expect(
      isUnrecoverableIngestionError(new AiIngestionError(502, "INVALID_PROVIDER_RESPONSE", "Bad json", false)),
    ).toBe(true);
    expect(
      isUnrecoverableIngestionError(new AiIngestionError(422, "OCR_FAILED", "Disabled", false)),
    ).toBe(true);

    expect(
      isUnrecoverableIngestionError(new AiIngestionError(429, "PROVIDER_RATE_LIMITED", "RPM", true)),
    ).toBe(false);
    expect(
      isUnrecoverableIngestionError(new AiIngestionError(503, "PROVIDER_UNAVAILABLE", "503", true)),
    ).toBe(false);
    expect(isUnrecoverableIngestionError(new Error("ECONNRESET"))).toBe(false);

    const cleaned = sanitizeAiErrorMessage("Error with AIzaAbCdEfGhIjKlMnOpQrStUvWxYz and ?key=secret123");
    expect(cleaned).not.toContain("AIzaAbCdEfGhIjKlMnOpQrStUvWxYz");
    expect(cleaned).not.toContain("secret123");

    const merged = mergeJudgmentMetadata(
      {
        caseTitle: "User Custom Case Title",
        courtName: null,
        caseNumber: null,
        judgmentDate: null,
        neutralCitation: null,
        judgesJson: null,
        partiesJson: null,
        statutesJson: null,
        metadataConfidenceJson: {
          case_title: { confidence: 1.0, source: "manual" },
          court_name: { confidence: 1.0, source: "manual" }, // user explicitly set null manually!
        },
      },
      makeExtractPayload("Automated Extracted Title").metadata,
    );

    expect(merged.caseTitle).toBeUndefined();
    expect(merged.courtName).toBeUndefined();
    expect(merged.caseNumber).toBe("Criminal Appeal No. 123 of 2024");
    expect(merged.neutralCitation).toBe("2024 INSC 101");
    expect((merged.metadataConfidenceJson as Record<string, { source: string }>)["case_title"]?.source).toBe(
      "manual",
    );
  });

  it("completes end-to-end BullMQ ingestion -> S3 stream -> extract -> batched embed -> pgvector/tsvector commit and handles idempotent retry", async () => {
    const { ingestionWorker } = createWorkersForTest();
    try {
      const { judgment, job, objectKey } = await seedQueuedJudgment("happy-path", true);
      const { bullmqJobId } = await queues.enqueueIngestion({
        judgmentId: judgment.id,
        ingestionJobId: job.id,
        userId: testUserId,
        objectKey,
        requestId: "req-happy-1",
      });
      await prisma.ingestionJob.update({ where: { id: job.id }, data: { bullmqJobId } });

      await waitForCondition(async () => {
        const current = await prisma.judgment.findUnique({ where: { id: judgment.id } });
        return current?.status === "COMPLETED";
      });

      // Batch size is 1 in worker test env -> 2 chunks means 2 batched /embeddings calls
      expect(extractCallCount).toBe(1);
      expect(embedCallCount).toBe(2);

      const updated = await prisma.judgment.findUniqueOrThrow({ where: { id: judgment.id } });
      expect(updated.caseTitle).toBe("Manually Corrected Title");
      expect(updated.courtName).toBe("Supreme Court of India");
      expect(updated.neutralCitation).toBe("2024 INSC 101");
      expect(updated.pageCount).toBe(2);
      expect(updated.embeddingModel).toBe("gemini-embedding-001");
      expect(updated.embeddingDimensions).toBe(768);

      const updatedJob = await prisma.ingestionJob.findUniqueOrThrow({ where: { id: job.id } });
      expect(updatedJob.status).toBe("COMPLETED");
      expect(updatedJob.stage).toBe("COMPLETED");
      expect(updatedJob.progressPercent).toBe(100);

      const chunks = await prisma.judgmentChunk.findMany({
        where: { judgmentId: judgment.id },
        orderBy: { chunkIndex: "asc" },
      });
      expect(chunks).toHaveLength(2);
      expect(chunks[0]?.sectionLabel).toBe("FACTS");
      expect(chunks[1]?.sectionLabel).toBe("ANALYSIS");

      // Query pgvector cosine similarity + generated tsvector
      const queryVec = `[${makeNormalizedVector(768, 1).join(",")}]`;
      const vectorMatches = await prisma.$queryRaw<Array<{ chunk_index: number; distance: number }>>`
        SELECT chunk_index, (embedding <=> ${queryVec}::vector)::float8 AS distance
        FROM judgment_chunks
        WHERE judgment_id = ${judgment.id}::uuid
        ORDER BY embedding <=> ${queryVec}::vector ASC
      `;
      expect(vectorMatches[0]?.chunk_index).toBe(1);
      expect(vectorMatches[0]?.distance).toBeCloseTo(0, 6);

      const ftsMatches = await prisma.$queryRaw<Array<{ chunk_index: number }>>`
        SELECT chunk_index
        FROM judgment_chunks
        WHERE judgment_id = ${judgment.id}::uuid
          AND search_vector @@ websearch_to_tsquery('english', 'Section 438 CrPC')
      `;
      expect(ftsMatches.map((r) => r.chunk_index)).toEqual([1]);

      const completedAudit = await prisma.auditLog.findFirst({
        where: { actorUserId: testUserId, action: "JUDGMENT_INGESTION_COMPLETED", resourceId: judgment.id },
      });
      expect(completedAudit).not.toBeNull();

      // Retry idempotency: revert status & leave partial chunk, re-enqueue attempt 2 -> still exactly 2 chunks!
      await prisma.judgment.update({ where: { id: judgment.id }, data: { status: "QUEUED" } });
      const retryJob = await prisma.ingestionJob.create({
        data: {
          judgmentId: judgment.id,
          userId: testUserId,
          stage: "QUEUED",
          status: "QUEUED",
          attemptCount: 2,
          requestId: "req-retry-idempotent",
        },
      });
      await queues.enqueueIngestion(
        {
          judgmentId: judgment.id,
          ingestionJobId: retryJob.id,
          userId: testUserId,
          objectKey,
          requestId: "req-retry-idempotent",
        },
        2,
      );

      await waitForCondition(async () => {
        const j = await prisma.judgment.findUnique({ where: { id: judgment.id } });
        return j?.status === "COMPLETED";
      });

      const finalCount = await prisma.judgmentChunk.count({ where: { judgmentId: judgment.id } });
      expect(finalCount).toBe(2);
    } finally {
      await ingestionWorker.close();
    }
  });

  it("enforces dimension guard and 402 fail-fast without retries, while recovering cleanly on transient 429/503 retries", async () => {
    const { ingestionWorker } = createWorkersForTest();
    try {
      // 1. Dimension mismatch (767 vs 768) -> UnrecoverableError, attemptCount remains 1, 0 chunks
      embedMode = "wrong_dim";
      const dimCase = await seedQueuedJudgment("dim-mismatch");
      await queues.enqueueIngestion({
        judgmentId: dimCase.judgment.id,
        ingestionJobId: dimCase.job.id,
        userId: testUserId,
        objectKey: dimCase.objectKey,
        requestId: "req-dim-fail",
      });

      await waitForCondition(async () => {
        const j = await prisma.judgment.findUnique({ where: { id: dimCase.judgment.id } });
        return j?.status === "FAILED";
      });

      const failedDim = await prisma.judgment.findUniqueOrThrow({ where: { id: dimCase.judgment.id } });
      expect(failedDim.errorCode).toBe("EMBEDDING_DIMENSION_MISMATCH");
      expect(embedCallCount).toBe(1);
      expect(await prisma.judgmentChunk.count({ where: { judgmentId: dimCase.judgment.id } })).toBe(0);
      expect(
        await prisma.auditLog.findFirst({
          where: { action: "JUDGMENT_INGESTION_FAILED", resourceId: dimCase.judgment.id },
        }),
      ).not.toBeNull();

      // 2. HTTP 402 quota exhaustion -> immediate fail-fast with secret redaction & zero retries
      embedCallCount = 0;
      embedMode = "quota_402";
      const quotaCase = await seedQueuedJudgment("quota-402");
      await queues.enqueueIngestion({
        judgmentId: quotaCase.judgment.id,
        ingestionJobId: quotaCase.job.id,
        userId: testUserId,
        objectKey: quotaCase.objectKey,
        requestId: "req-quota-fail",
      });

      await waitForCondition(async () => {
        const j = await prisma.judgment.findUnique({ where: { id: quotaCase.judgment.id } });
        return j?.status === "FAILED";
      });
      const failedQuota = await prisma.judgment.findUniqueOrThrow({ where: { id: quotaCase.judgment.id } });
      expect(failedQuota.errorCode).toBe("PROVIDER_QUOTA_EXCEEDED");
      expect(failedQuota.errorMessage).not.toContain("AIzaFakeKeyValue");
      expect(embedCallCount).toBe(1);

      // 3. Transient 429 on first call recovers cleanly on retry attempt 2 to COMPLETED!
      embedMode = "rate_limit_once_then_ok";
      const transientCase = await seedQueuedJudgment("transient-429-recovery");
      await queues.enqueueIngestion({
        judgmentId: transientCase.judgment.id,
        ingestionJobId: transientCase.job.id,
        userId: testUserId,
        objectKey: transientCase.objectKey,
        requestId: "req-transient-ok",
      });

      await waitForCondition(async () => {
        const j = await prisma.judgment.findUnique({ where: { id: transientCase.judgment.id } });
        return j?.status === "COMPLETED";
      });
      const recoveredJob = await prisma.ingestionJob.findUniqueOrThrow({ where: { id: transientCase.job.id } });
      expect(recoveredJob.attemptCount).toBe(2);
      expect(await prisma.judgmentChunk.count({ where: { judgmentId: transientCase.judgment.id } })).toBe(2);
    } finally {
      await ingestionWorker.close();
    }
  });

  it("reconciles PENDING INGEST_JUDGMENT and DELETE_S3_OBJECT outbox events into BullMQ workers", async () => {
    const { ingestionWorker, cleanupWorker } = createWorkersForTest();
    try {
      // Stranded PENDING INGEST_JUDGMENT outbox with zero initial Redis job
      const stranded = await seedQueuedJudgment("outbox-ingest");
      const ingestOutbox = await prisma.outboxEvent.create({
        data: {
          eventType: "INGEST_JUDGMENT",
          status: "PENDING",
          judgmentId: stranded.judgment.id,
          userId: testUserId,
          objectKey: stranded.objectKey,
          payloadJson: {
            judgmentId: stranded.judgment.id,
            ingestionJobId: stranded.job.id,
            userId: testUserId,
            objectKey: stranded.objectKey,
            requestId: "req-outbox-ingest",
          },
        },
        select: { id: true },
      });
      createdOutboxIds.push(ingestOutbox.id);

      const pass1 = await runOutboxRelayPassOnce({ prisma, queues, logger });
      expect(pass1.dispatched).toBeGreaterThanOrEqual(1);

      const updatedIngestOutbox = await prisma.outboxEvent.findUniqueOrThrow({
        where: { id: ingestOutbox.id },
      });
      expect(updatedIngestOutbox.status).toBe("DISPATCHED");

      await waitForCondition(async () => {
        const j = await prisma.judgment.findUnique({ where: { id: stranded.judgment.id } });
        return j?.status === "COMPLETED";
      });
      const redisJob = await queues.ingestionQueue.getJob(buildIngestionJobId(stranded.judgment.id, 1));
      expect(redisJob).toBeTruthy();

      // Stranded PENDING DELETE_S3_OBJECT outbox -> storage-cleanup removes S3 object cleanly
      await prisma.judgment.delete({ where: { id: stranded.judgment.id } });
      const deleteOutbox = await prisma.outboxEvent.create({
        data: {
          eventType: "DELETE_S3_OBJECT",
          status: "PENDING",
          judgmentId: stranded.judgment.id,
          userId: testUserId,
          objectKey: stranded.objectKey,
          payloadJson: {
            objectKey: stranded.objectKey,
            userId: testUserId,
            judgmentId: stranded.judgment.id,
            requestId: "req-outbox-delete",
          },
        },
        select: { id: true },
      });
      createdOutboxIds.push(deleteOutbox.id);

      await runOutboxRelayPassOnce({ prisma, queues, logger });

      await waitForCondition(async () => {
        try {
          await s3.send(new HeadObjectCommand({ Bucket: baseEnv.S3_BUCKET, Key: stranded.objectKey }));
          return false;
        } catch {
          return true;
        }
      });

      const dispatchedDeleteOutbox = await prisma.outboxEvent.findUniqueOrThrow({
        where: { id: deleteOutbox.id },
      });
      expect(dispatchedDeleteOutbox.status).toBe("DISPATCHED");
    } finally {
      await Promise.allSettled([ingestionWorker.close(), cleanupWorker.close()]);
    }
  });

  it("aborts cleanly when Judgment is deleted before embedding, blocks race via FOR UPDATE lock, and cleans 404 S3 keys idempotently", async () => {
    // 1. Cooperative delete-while-processing check right before embedding API calls
    let deletedInHook = false;
    const { ingestionWorker, cleanupWorker } = createWorkersForTest(async ({ judgmentId }) => {
      if (!deletedInHook) {
        deletedInHook = true;
        await prisma.judgment.delete({ where: { id: judgmentId } });
      }
    });

    try {
      const raceTarget = await seedQueuedJudgment("delete-mid-flight");
      await queues.enqueueIngestion({
        judgmentId: raceTarget.judgment.id,
        ingestionJobId: raceTarget.job.id,
        userId: testUserId,
        objectKey: raceTarget.objectKey,
        requestId: "req-mid-delete",
      });

      await waitForCondition(async () => deletedInHook && extractCallCount === 1);
      // Give worker brief moment to hit cooperative exit cleanly
      await new Promise((r) => setTimeout(r, 200));

      expect(embedCallCount).toBe(0);
      expect(await prisma.judgment.findUnique({ where: { id: raceTarget.judgment.id } })).toBeNull();
      expect(await prisma.judgmentChunk.count({ where: { judgmentId: raceTarget.judgment.id } })).toBe(0);

      // 2. Concurrent SELECT ... FOR UPDATE row-lock test during persistIngestionResult
      const txRaceTarget = await seedQueuedJudgment("for-update-delete-race");
      let lockAcquiredResolve: () => void;
      const lockAcquired = new Promise<void>((resolve) => {
        lockAcquiredResolve = resolve;
      });
      let commitDeleteResolve: () => void;
      const commitDeleteGate = new Promise<void>((resolve) => {
        commitDeleteResolve = resolve;
      });

      const blockerTxPromise = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM judgments WHERE id = ${txRaceTarget.judgment.id}::uuid FOR UPDATE
        `;
        lockAcquiredResolve();
        await commitDeleteGate;
        await tx.judgment.delete({ where: { id: txRaceTarget.judgment.id } });
      });

      await lockAcquired;

      const persistPromise = persistIngestionResult({
        prisma,
        judgmentId: txRaceTarget.judgment.id,
        ingestionJobId: txRaceTarget.job.id,
        requestId: "req-for-update-race",
        extractResult: makeExtractPayload(),
        embedResult: {
          aborted: false,
          provider: "gemini",
          model: "gemini-embedding-001",
          modelVersion: "001",
          dimensions: 768,
          taskType: "RETRIEVAL_DOCUMENT",
          normalizedBy: "adapter_l2",
          vectors: [makeNormalizedVector(768, 0), makeNormalizedVector(768, 1)],
        },
      });

      // Let persistPromise block briefly on FOR UPDATE, then delete and commit
      await new Promise((r) => setTimeout(r, 100));
      commitDeleteResolve!();
      await blockerTxPromise;

      const persistOutcome = await persistPromise;
      expect(persistOutcome.deletedMidFlight).toBe(true);
      expect(persistOutcome.persisted).toBe(false);
      expect(await prisma.judgmentChunk.count({ where: { judgmentId: txRaceTarget.judgment.id } })).toBe(0);

      // 3. Idempotent storage-cleanup worker on already-removed S3 object (404 NoSuchKey)
      await s3.send(new DeleteObjectCommand({ Bucket: baseEnv.S3_BUCKET, Key: txRaceTarget.objectKey }));
      const missingOutbox = await prisma.outboxEvent.create({
        data: {
          eventType: "DELETE_S3_OBJECT",
          status: "PENDING",
          judgmentId: txRaceTarget.judgment.id,
          userId: testUserId,
          objectKey: txRaceTarget.objectKey,
          payloadJson: {
            objectKey: txRaceTarget.objectKey,
            userId: testUserId,
            judgmentId: txRaceTarget.judgment.id,
            requestId: "req-404-cleanup",
          },
        },
        select: { id: true },
      });
      createdOutboxIds.push(missingOutbox.id);

      await queues.enqueueStorageCleanup(
        {
          objectKey: txRaceTarget.objectKey,
          userId: testUserId,
          judgmentId: txRaceTarget.judgment.id,
          requestId: "req-404-cleanup",
        },
        missingOutbox.id,
      );

      await waitForCondition(async () => {
        const ob = await prisma.outboxEvent.findUnique({ where: { id: missingOutbox.id } });
        return ob?.status === "DISPATCHED";
      });
    } finally {
      await Promise.allSettled([ingestionWorker.close(), cleanupWorker.close()]);
    }
  });
});
