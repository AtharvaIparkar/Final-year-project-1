import type { Logger } from "pino";
import { z } from "zod";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { recordAuditSafe } from "../audit/audit.service.js";
import { sanitizeAiErrorMessage } from "../judgments/judgment.ai-client.js";
import type { IngestionQueues } from "./ingestion.queue.js";

const ingestOutboxPayloadSchema = z.object({
  judgmentId: z.string().uuid(),
  ingestionJobId: z.string().uuid(),
  userId: z.string().uuid(),
  objectKey: z.string().min(1),
  requestId: z.string().min(1),
  attemptCount: z.number().int().min(1).optional(),
});

const deleteOutboxPayloadSchema = z.object({
  objectKey: z.string().min(1),
  userId: z.string().uuid(),
  judgmentId: z.string().uuid(),
  requestId: z.string().min(1),
});

interface LockedOutboxRow {
  id: string;
  event_type: string;
  judgment_id: string | null;
  user_id: string;
  object_key: string;
  payload_json: unknown;
  attempts: number;
}

export interface OutboxRelayDeps {
  prisma: AppPrismaClient;
  queues: IngestionQueues;
  logger: Logger;
  intervalMs?: number;
  batchSize?: number;
  maxAttempts?: number;
}

export interface OutboxRelayPassStats {
  claimed: number;
  dispatched: number;
  requeued: number;
  failed: number;
}

export interface OutboxRelayHandle {
  stop(): Promise<void>;
}

export async function runOutboxRelayPassOnce({
  prisma,
  queues,
  logger,
  batchSize = 20,
  maxAttempts = 5,
}: Omit<OutboxRelayDeps, "intervalMs">): Promise<OutboxRelayPassStats> {
  return prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<LockedOutboxRow[]>`
        SELECT
          id,
          event_type::text,
          judgment_id,
          user_id,
          object_key,
          payload_json,
          attempts
        FROM outbox_events
        WHERE status = 'PENDING'::"OutboxStatus"
          AND next_retry_at <= NOW()
        ORDER BY created_at ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      `;

      const stats: OutboxRelayPassStats = {
        claimed: rows.length,
        dispatched: 0,
        requeued: 0,
        failed: 0,
      };

      for (const row of rows) {
        try {
          if (row.event_type === "INGEST_JUDGMENT") {
            const parsed = ingestOutboxPayloadSchema.safeParse(row.payload_json);
            if (!parsed.success) {
              await tx.outboxEvent.update({
                where: { id: row.id },
                data: {
                  status: "FAILED",
                  attempts: row.attempts + 1,
                  lastError: "Invalid INGEST_JUDGMENT outbox payload",
                },
              });
              stats.failed += 1;
              continue;
            }

            const payload = parsed.data;
            const judgment = await tx.judgment.findUnique({
              where: { id: payload.judgmentId },
              select: { id: true, status: true },
            });

            if (!judgment || judgment.status === "COMPLETED") {
              await tx.outboxEvent.update({
                where: { id: row.id },
                data: {
                  status: "DISPATCHED",
                  dispatchedAt: new Date(),
                  lastError: null,
                },
              });
              stats.dispatched += 1;
              continue;
            }

            const { bullmqJobId } = await queues.enqueueIngestion(
              {
                judgmentId: payload.judgmentId,
                ingestionJobId: payload.ingestionJobId,
                userId: payload.userId,
                objectKey: payload.objectKey,
                requestId: payload.requestId,
              },
              payload.attemptCount ?? 1,
            );

            await tx.ingestionJob.updateMany({
              where: { id: payload.ingestionJobId, bullmqJobId: null },
              data: { bullmqJobId },
            });

            await tx.outboxEvent.update({
              where: { id: row.id },
              data: {
                status: "DISPATCHED",
                dispatchedAt: new Date(),
                lastError: null,
              },
            });
            stats.dispatched += 1;
            continue;
          }

          if (row.event_type === "DELETE_S3_OBJECT") {
            const parsed = deleteOutboxPayloadSchema.safeParse(row.payload_json);
            if (!parsed.success) {
              await tx.outboxEvent.update({
                where: { id: row.id },
                data: {
                  status: "FAILED",
                  attempts: row.attempts + 1,
                  lastError: "Invalid DELETE_S3_OBJECT outbox payload",
                },
              });
              stats.failed += 1;
              continue;
            }

            await queues.enqueueStorageCleanup(parsed.data, row.id);
            await tx.outboxEvent.update({
              where: { id: row.id },
              data: {
                status: "DISPATCHED",
                dispatchedAt: new Date(),
                lastError: null,
              },
            });
            stats.dispatched += 1;
            continue;
          }

          await tx.outboxEvent.update({
            where: { id: row.id },
            data: {
              status: "FAILED",
              attempts: row.attempts + 1,
              lastError: `Unsupported outbox event type: ${row.event_type}`,
            },
          });
          stats.failed += 1;
        } catch (error) {
          const nextAttempts = row.attempts + 1;
          const safeErr = sanitizeAiErrorMessage(
            error instanceof Error ? error.message : "Outbox dispatch error",
          );
          const exhausted = nextAttempts >= maxAttempts;

          if (exhausted) {
            await tx.outboxEvent.update({
              where: { id: row.id },
              data: {
                status: "FAILED",
                attempts: nextAttempts,
                lastError: safeErr,
              },
            });
            stats.failed += 1;
            logger.error(
              { outboxEventId: row.id, eventType: row.event_type, attempts: nextAttempts },
              "Outbox event permanently failed after max attempts",
            );
            await recordAuditSafe(tx, logger, {
              actorUserId: row.user_id,
              action: "OUTBOX_DISPATCH_FAILED",
              resourceType: "outbox_event",
              resourceId: row.id,
              metadata: {
                eventType: row.event_type,
                judgmentId: row.judgment_id,
                attempts: nextAttempts,
                lastError: safeErr,
              },
            });
          } else {
            const delayMs = Math.min(60_000, 1_000 * 2 ** nextAttempts);
            await tx.outboxEvent.update({
              where: { id: row.id },
              data: {
                status: "PENDING",
                attempts: nextAttempts,
                nextRetryAt: new Date(Date.now() + delayMs),
                lastError: safeErr,
              },
            });
            stats.requeued += 1;
          }
        }
      }

      return stats;
    },
    { timeout: 30_000 },
  );
}

export function startOutboxRelay({
  prisma,
  queues,
  logger,
  intervalMs = 5_000,
  batchSize = 20,
  maxAttempts = 5,
}: OutboxRelayDeps): OutboxRelayHandle {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let inFlightPass: Promise<void> | null = null;

  const scheduleNext = () => {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      void tick();
    }, intervalMs);
    timer.unref();
  };

  const tick = async () => {
    if (stopped) {
      return;
    }
    inFlightPass = (async () => {
      try {
        await runOutboxRelayPassOnce({ prisma, queues, logger, batchSize, maxAttempts });
      } catch (error) {
        logger.warn(
          { errorName: error instanceof Error ? error.name : "UnknownError" },
          "Outbox relay pass failed",
        );
      }
    })();

    try {
      await inFlightPass;
    } finally {
      inFlightPass = null;
      scheduleNext();
    }
  };

  scheduleNext();

  return {
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlightPass) {
        await inFlightPass.catch(() => undefined);
      }
    },
  };
}

export async function stopOutboxRelay(handle: OutboxRelayHandle): Promise<void> {
  await handle.stop();
}
