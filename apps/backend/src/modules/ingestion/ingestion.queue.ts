import { Queue, type ConnectionOptions } from "bullmq";
import type { Logger } from "pino";

export const INGESTION_QUEUE_NAME = "judgment-ingestion";
export const STORAGE_CLEANUP_QUEUE_NAME = "storage-cleanup";
export const STORAGE_CLEANUP_JOB_NAME = "delete-s3-object";

export interface IngestJudgmentJobPayload {
  judgmentId: string;
  ingestionJobId: string;
  userId: string;
  objectKey: string;
  requestId: string;
}

export interface DeleteS3ObjectJobPayload {
  objectKey: string;
  userId: string;
  judgmentId: string;
  requestId: string;
}

export interface IngestionQueues {
  readonly ingestionQueue: Queue<IngestJudgmentJobPayload, unknown, string>;
  readonly cleanupQueue: Queue<DeleteS3ObjectJobPayload, unknown, string>;
  enqueueIngestion(
    payload: IngestJudgmentJobPayload,
    attemptCount?: number,
  ): Promise<{ bullmqJobId: string }>;
  removeQueuedIngestion(judgmentId: string, attemptCount?: number): Promise<void>;
  enqueueStorageCleanup(
    payload: DeleteS3ObjectJobPayload,
    outboxEventId: string,
  ): Promise<{ bullmqJobId: string }>;
  close(): Promise<void>;
}

export function buildBullMqConnectionOptions(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const dbSegment = parsed.pathname.replace(/^\//, "");
  const parsedDb = dbSegment ? Number.parseInt(dbSegment, 10) : 0;

  return {
    host: parsed.hostname,
    port: parsed.port ? Number.parseInt(parsed.port, 10) : 6379,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(Number.isFinite(parsedDb) && parsedDb > 0 ? { db: parsedDb } : {}),
    ...(parsed.protocol === "rediss:" ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
    lazyConnect: true,
  };
}

// BullMQ rejects ':' inside custom jobId values, so use underscore delimiters.
export function buildIngestionJobId(judgmentId: string, attemptCount = 1): string {
  return attemptCount <= 1
    ? `ingest_${judgmentId}`
    : `ingest_${judgmentId}_attempt_${attemptCount}`;
}

export function buildStorageCleanupJobId(judgmentId: string, outboxEventId: string): string {
  return `cleanup_${judgmentId}_${outboxEventId}`;
}

export interface IngestionQueueOptions {
  prefix?: string;
  ingestionBackoffDelayMs?: number;
  cleanupBackoffDelayMs?: number;
}

export function createIngestionQueues(
  redisUrl: string,
  logger: Logger,
  prefixOrOptions: string | IngestionQueueOptions = "lra:bull",
): IngestionQueues {
  const options =
    typeof prefixOrOptions === "string" ? { prefix: prefixOrOptions } : prefixOrOptions;
  const prefix = options.prefix ?? "lra:bull";
  const ingestionBackoffDelayMs = options.ingestionBackoffDelayMs ?? 5_000;
  const cleanupBackoffDelayMs = options.cleanupBackoffDelayMs ?? 5_000;
  const connection = buildBullMqConnectionOptions(redisUrl);

  const ingestionQueue = new Queue<IngestJudgmentJobPayload, unknown, string>(
    INGESTION_QUEUE_NAME,
    {
      connection,
      prefix,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: ingestionBackoffDelayMs,
        },
        removeOnComplete: 500,
        removeOnFail: 1_000,
      },
    },
  );

  const cleanupQueue = new Queue<DeleteS3ObjectJobPayload, unknown, string>(
    STORAGE_CLEANUP_QUEUE_NAME,
    {
      connection,
      prefix,
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: "exponential",
          delay: cleanupBackoffDelayMs,
        },
        removeOnComplete: 500,
        removeOnFail: 1_000,
      },
    },
  );

  return {
    ingestionQueue,
    cleanupQueue,

    async enqueueIngestion(payload, attemptCount = 1) {
      const bullmqJobId = buildIngestionJobId(payload.judgmentId, attemptCount);
      await ingestionQueue.add("ingest-judgment", payload, { jobId: bullmqJobId });
      return { bullmqJobId };
    },

    async removeQueuedIngestion(judgmentId, attemptCount = 1) {
      const candidateIds = [
        buildIngestionJobId(judgmentId, 1),
        ...(attemptCount > 1 ? [buildIngestionJobId(judgmentId, attemptCount)] : []),
      ];
      for (const jobId of candidateIds) {
        try {
          const existing = await ingestionQueue.getJob(jobId);
          if (!existing) {
            continue;
          }
          const state = await existing.getState();
          if (state === "waiting" || state === "delayed" || state === "prioritized") {
            await existing.remove();
          }
        } catch (error) {
          logger.warn(
            {
              judgmentId,
              jobId,
              errorName: error instanceof Error ? error.name : "UnknownError",
            },
            "Best-effort queued BullMQ job removal failed",
          );
        }
      }
    },

    async enqueueStorageCleanup(payload, outboxEventId) {
      const bullmqJobId = buildStorageCleanupJobId(payload.judgmentId, outboxEventId);
      await cleanupQueue.add(STORAGE_CLEANUP_JOB_NAME, payload, { jobId: bullmqJobId });
      return { bullmqJobId };
    },

    async close() {
      await Promise.allSettled([ingestionQueue.close(), cleanupQueue.close()]);
    },
  };
}
