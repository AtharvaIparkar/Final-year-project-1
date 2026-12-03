import type { S3Client } from "@aws-sdk/client-s3";
import { UnrecoverableError, Worker, type Job } from "bullmq";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { AppError } from "../../middleware/error-handler.js";
import {
  createJudgmentAiClient,
  isUnrecoverableIngestionError,
  sanitizeAiErrorMessage,
  type JudgmentAiClient,
} from "../judgments/judgment.ai-client.js";
import { createJudgmentStorage, type JudgmentStorage } from "../judgments/judgment.storage.js";
import {
  checkJudgmentRunnableState,
  markJudgmentIngestionFailed,
  persistIngestionResult,
  recordTransientJobAttemptError,
  updateIngestionStageProgress,
  validateActiveEmbeddingIndexConfig,
} from "./ingestion.persistence.js";
import {
  INGESTION_QUEUE_NAME,
  STORAGE_CLEANUP_QUEUE_NAME,
  buildBullMqConnectionOptions,
  type DeleteS3ObjectJobPayload,
  type IngestJudgmentJobPayload,
  type IngestionQueues,
} from "./ingestion.queue.js";
import { startOutboxRelay, stopOutboxRelay, type OutboxRelayHandle } from "./outbox.relay.js";

export const INGESTION_LOCK_DURATION_MS = 300_000;
export const INGESTION_STALLED_INTERVAL_MS = 60_000;
export const INGESTION_LOCK_RENEW_INTERVAL_MS = 60_000;
export const INGESTION_CONCURRENCY = 2;

export interface IngestionWorkerDeps {
  env: AppEnv;
  prisma: AppPrismaClient;
  logger: Logger;
  storage: JudgmentStorage;
  aiClient: JudgmentAiClient;
  prefix?: string;
  lockDurationMs?: number;
  lockRenewIntervalMs?: number;
  stalledIntervalMs?: number;
  concurrency?: number;
  onBeforeEmbed?: (context: { judgmentId: string; chunkCount: number }) => Promise<void>;
}

export interface StorageCleanupWorkerDeps {
  env: AppEnv;
  prisma: AppPrismaClient;
  logger: Logger;
  storage: JudgmentStorage;
  prefix?: string;
  concurrency?: number;
}

export interface IngestionRuntimeHandle {
  ingestionWorker: Worker<IngestJudgmentJobPayload, unknown, string>;
  cleanupWorker: Worker<DeleteS3ObjectJobPayload, unknown, string>;
  outboxRelay: OutboxRelayHandle;
  close(): Promise<void>;
}

export function createIngestionWorker({
  env,
  prisma,
  logger,
  storage,
  aiClient,
  prefix = "lra:bull",
  lockDurationMs = INGESTION_LOCK_DURATION_MS,
  lockRenewIntervalMs = INGESTION_LOCK_RENEW_INTERVAL_MS,
  stalledIntervalMs = INGESTION_STALLED_INTERVAL_MS,
  concurrency = INGESTION_CONCURRENCY,
  onBeforeEmbed,
}: IngestionWorkerDeps): Worker<IngestJudgmentJobPayload, unknown, string> {
  const connection = buildBullMqConnectionOptions(env.REDIS_URL);

  const worker = new Worker<IngestJudgmentJobPayload, unknown, string>(
    INGESTION_QUEUE_NAME,
    async (job: Job<IngestJudgmentJobPayload>, token?: string) => {
      const { judgmentId, ingestionJobId, userId, objectKey, requestId } = job.data;

      const extendLockSafely = async () => {
        if (!token) {
          return;
        }
        await job.extendLock(token, lockDurationMs).catch(() => undefined);
      };

      const heartbeat =
        token && lockRenewIntervalMs > 0
          ? setInterval(() => {
              void extendLockSafely();
            }, lockRenewIntervalMs)
          : null;
      heartbeat?.unref();

      try {
        storage.assertOwnedObjectKey(objectKey, userId, judgmentId);

        const initialState = await checkJudgmentRunnableState(prisma, judgmentId);
        if (!initialState.exists) {
          return { outcome: "deleted_before_start" };
        }
        if (initialState.status === "COMPLETED") {
          return { outcome: "already_completed" };
        }

        await validateActiveEmbeddingIndexConfig(prisma, env);

        const extractingState = await updateIngestionStageProgress({
          prisma,
          judgmentId,
          ingestionJobId,
          judgmentStatus: "EXTRACTING",
          stage: "EXTRACTING",
          progressPercent: 10,
          attemptCount: job.attemptsMade + 1,
          markStarted: true,
        });
        if (!extractingState.exists) {
          return { outcome: "deleted_mid_flight" };
        }
        if (extractingState.alreadyCompleted) {
          return { outcome: "already_completed" };
        }

        const objectStream = await storage.getObjectStream(objectKey);
        const filename = initialState.originalFilename ?? `${judgmentId}.pdf`;
        const extractResult = await aiClient.extractAndChunkPdf({
          pdfStream: objectStream.stream,
          filename,
          requestId,
          timeoutMs: env.AI_INGEST_TIMEOUT_MS,
        });

        await extendLockSafely();

        if (extractResult.ocr_page_count > 0) {
          const ocrState = await updateIngestionStageProgress({
            prisma,
            judgmentId,
            ingestionJobId,
            judgmentStatus: "OCR_PROCESSING",
            stage: "OCR_PROCESSING",
            progressPercent: 30,
          });
          if (!ocrState.exists) {
            return { outcome: "deleted_mid_flight" };
          }
          if (ocrState.alreadyCompleted) {
            return { outcome: "already_completed" };
          }
        }

        const chunkingState = await updateIngestionStageProgress({
          prisma,
          judgmentId,
          ingestionJobId,
          judgmentStatus: "CHUNKING",
          stage: "CHUNKING",
          progressPercent: 40,
        });
        if (!chunkingState.exists) {
          return { outcome: "deleted_mid_flight" };
        }
        if (chunkingState.alreadyCompleted) {
          return { outcome: "already_completed" };
        }

        if (extractResult.chunks.length === 0) {
          throw new AppError(
            422,
            "NO_EXTRACTABLE_TEXT",
            "PDF extraction produced no readable chunks",
          );
        }

        if (onBeforeEmbed) {
          await onBeforeEmbed({
            judgmentId,
            chunkCount: extractResult.chunks.length,
          });
        }

        // Cooperative delete-while-processing check right before any hosted embedding API call.
        const embeddingState = await updateIngestionStageProgress({
          prisma,
          judgmentId,
          ingestionJobId,
          judgmentStatus: "EMBEDDING",
          stage: "EMBEDDING",
          progressPercent: 60,
        });
        if (!embeddingState.exists) {
          return { outcome: "deleted_mid_flight" };
        }
        if (embeddingState.alreadyCompleted) {
          return { outcome: "already_completed" };
        }

        const embedResult = await aiClient.embedChunkBatches({
          texts: extractResult.chunks.map((c) => c.content),
          inputType: "passage",
          requestId,
          batchSize: env.EMBEDDING_BATCH_SIZE,
          shouldAbort: async () => {
            const state = await checkJudgmentRunnableState(prisma, judgmentId);
            return !state.exists || state.status === "COMPLETED";
          },
          onBatchCompleted: async (done, total) => {
            await extendLockSafely();
            const progress = 60 + Math.round((done / total) * 25);
            await updateIngestionStageProgress({
              prisma,
              judgmentId,
              ingestionJobId,
              judgmentStatus: "EMBEDDING",
              stage: "EMBEDDING",
              progressPercent: Math.min(85, progress),
            });
          },
        });

        if (embedResult.aborted) {
          return { outcome: "deleted_mid_flight" };
        }

        await extendLockSafely();

        const indexingState = await updateIngestionStageProgress({
          prisma,
          judgmentId,
          ingestionJobId,
          judgmentStatus: "EMBEDDING",
          stage: "INDEXING",
          progressPercent: 90,
        });
        if (!indexingState.exists) {
          return { outcome: "deleted_mid_flight" };
        }
        if (indexingState.alreadyCompleted) {
          return { outcome: "already_completed" };
        }

        const persisted = await persistIngestionResult({
          prisma,
          judgmentId,
          ingestionJobId,
          requestId,
          extractResult,
          embedResult,
        });

        if (persisted.deletedMidFlight) {
          return { outcome: "deleted_mid_flight" };
        }
        if (persisted.alreadyCompleted) {
          return { outcome: "already_completed" };
        }

        return {
          outcome: "completed",
          chunkCount: persisted.chunkCount,
        };
      } catch (error) {
        const isPermanent = isUnrecoverableIngestionError(error);
        const errorCode = error instanceof AppError ? error.code : "INGESTION_ERROR";
        const rawMessage = error instanceof Error ? error.message : "Judgment ingestion failed";
        const safeMessage = sanitizeAiErrorMessage(rawMessage);
        const currentAttempt = job.attemptsMade + 1;
        const maxAttempts = job.opts.attempts ?? 3;
        const willRetry = !isPermanent && currentAttempt < maxAttempts;

        if (willRetry) {
          await recordTransientJobAttemptError({
            prisma,
            judgmentId,
            ingestionJobId,
            errorCode,
            errorMessage: safeMessage,
            attemptCount: currentAttempt,
          });
          logger.warn(
            {
              judgmentId,
              ingestionJobId,
              requestId,
              errorCode,
              attempt: currentAttempt,
              maxAttempts,
            },
            "Transient ingestion failure; scheduling retry",
          );
          throw error;
        }

        await markJudgmentIngestionFailed({
          prisma,
          judgmentId,
          ingestionJobId,
          requestId,
          errorCode,
          errorMessage: safeMessage,
          attemptCount: currentAttempt,
        });

        logger.error(
          {
            judgmentId,
            ingestionJobId,
            requestId,
            errorCode,
            isPermanent,
            attempt: currentAttempt,
          },
          "Judgment ingestion failed",
        );

        if (isPermanent) {
          throw new UnrecoverableError(safeMessage);
        }
        throw error;
      } finally {
        if (heartbeat) {
          clearInterval(heartbeat);
        }
      }
    },
    {
      connection,
      prefix,
      concurrency,
      lockDuration: lockDurationMs,
      stalledInterval: stalledIntervalMs,
    },
  );

  worker.on("error", (error) => {
    logger.error(
      { errorName: error instanceof Error ? error.name : "UnknownError" },
      "BullMQ ingestion worker connection error",
    );
  });

  return worker;
}

export function createStorageCleanupWorker({
  env,
  prisma,
  logger,
  storage,
  prefix = "lra:bull",
  concurrency = 2,
}: StorageCleanupWorkerDeps): Worker<DeleteS3ObjectJobPayload, unknown, string> {
  const connection = buildBullMqConnectionOptions(env.REDIS_URL);

  const worker = new Worker<DeleteS3ObjectJobPayload, unknown, string>(
    STORAGE_CLEANUP_QUEUE_NAME,
    async (job: Job<DeleteS3ObjectJobPayload>) => {
      const { objectKey, userId, judgmentId, requestId } = job.data;
      storage.assertOwnedObjectKey(objectKey, userId, judgmentId);

      const deleteRes = await storage.deleteObjectBestEffort(objectKey);

      await prisma.outboxEvent.updateMany({
        where: {
          eventType: "DELETE_S3_OBJECT",
          status: "PENDING",
          objectKey,
        },
        data: {
          status: "DISPATCHED",
          dispatchedAt: new Date(),
          lastError: null,
        },
      });

      logger.info(
        {
          judgmentId,
          requestId,
          alreadyMissing: deleteRes.alreadyMissing,
        },
        "Storage cleanup completed",
      );

      return {
        deleted: true,
        alreadyMissing: deleteRes.alreadyMissing,
      };
    },
    {
      connection,
      prefix,
      concurrency,
    },
  );

  worker.on("error", (error) => {
    logger.error(
      { errorName: error instanceof Error ? error.name : "UnknownError" },
      "BullMQ storage-cleanup worker connection error",
    );
  });

  return worker;
}

export function startIngestionRuntime({
  env,
  prisma,
  logger,
  s3,
  queues,
  storage,
  aiClient,
  prefix = "lra:bull",
}: {
  env: AppEnv;
  prisma: AppPrismaClient;
  logger: Logger;
  s3: S3Client;
  queues: IngestionQueues;
  storage?: JudgmentStorage;
  aiClient?: JudgmentAiClient;
  prefix?: string;
}): IngestionRuntimeHandle {
  const resolvedStorage =
    storage ??
    createJudgmentStorage({
      s3,
      bucket: env.S3_BUCKET,
      logger,
    });
  const resolvedAiClient = aiClient ?? createJudgmentAiClient({ env, logger });

  const ingestionWorker = createIngestionWorker({
    env,
    prisma,
    logger,
    storage: resolvedStorage,
    aiClient: resolvedAiClient,
    prefix,
  });

  const cleanupWorker = createStorageCleanupWorker({
    env,
    prisma,
    logger,
    storage: resolvedStorage,
    prefix,
  });

  const outboxRelay = startOutboxRelay({
    prisma,
    queues,
    logger,
    intervalMs: env.OUTBOX_RELAY_INTERVAL_MS,
  });

  return {
    ingestionWorker,
    cleanupWorker,
    outboxRelay,
    async close() {
      await stopOutboxRelay(outboxRelay);
      await Promise.allSettled([ingestionWorker.close(), cleanupWorker.close()]);
    },
  };
}
