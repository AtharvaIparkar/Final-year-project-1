import crypto from "node:crypto";
import fs from "node:fs";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import { Prisma, type Judgment, type IngestionJob } from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { AppError } from "../../middleware/error-handler.js";
import { recordAuditEntry } from "../audit/audit.service.js";
import type { IngestionQueues } from "../ingestion/ingestion.queue.js";
import type { JudgmentAiClient } from "./judgment.ai-client.js";
import {
  inspectTempPdfFile,
  isPdfFilenameAndMimeValid,
  sanitizeUploadFilename,
  type UpdateJudgmentMetadataInput,
} from "./judgment.schemas.js";
import type { JudgmentObjectStream, JudgmentStorage } from "./judgment.storage.js";

export interface PublicJudgmentDto {
  id: string;
  visibility: string;
  status: string;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256Checksum: string;
  pageCount: number | null;
  caseTitle: string | null;
  courtName: string | null;
  caseNumber: string | null;
  judgmentDate: string | null;
  neutralCitation: string | null;
  judges: unknown;
  parties: unknown;
  statutes: unknown;
  metadataConfidence: unknown;
  embeddingProvider: string | null;
  embeddingModel: string | null;
  embeddingModelVersion: string | null;
  embeddingDimensions: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicIngestionJobDto {
  id: string;
  judgmentId: string;
  stage: string;
  status: string;
  progressPercent: number;
  attemptCount: number;
  requestId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JudgmentServiceDeps {
  prisma: AppPrismaClient;
  env: AppEnv;
  logger: Logger;
  storage: JudgmentStorage;
  aiClient: JudgmentAiClient;
  queues: IngestionQueues;
}

function serializeJudgment(row: Judgment): PublicJudgmentDto {
  return {
    id: row.id,
    visibility: row.visibility,
    status: row.status,
    originalFilename: row.originalFilename,
    mimeType: row.mimeType,
    fileSizeBytes: row.fileSizeBytes,
    sha256Checksum: row.sha256Checksum,
    pageCount: row.pageCount,
    caseTitle: row.caseTitle,
    courtName: row.courtName,
    caseNumber: row.caseNumber,
    judgmentDate: row.judgmentDate ? row.judgmentDate.toISOString().slice(0, 10) : null,
    neutralCitation: row.neutralCitation,
    judges: row.judgesJson,
    parties: row.partiesJson,
    statutes: row.statutesJson,
    metadataConfidence: row.metadataConfidenceJson,
    embeddingProvider: row.embeddingProvider,
    embeddingModel: row.embeddingModel,
    embeddingModelVersion: row.embeddingModelVersion,
    embeddingDimensions: row.embeddingDimensions,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeIngestionJob(row: IngestionJob): PublicIngestionJobDto {
  return {
    id: row.id,
    judgmentId: row.judgmentId,
    stage: row.stage,
    status: row.status,
    progressPercent: row.progressPercent,
    attemptCount: row.attemptCount,
    requestId: row.requestId,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

async function unlinkTempFileSafe(filePath: string, logger: Logger): Promise<void> {
  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return;
    }
    logger.warn(
      { errorName: error instanceof Error ? error.name : "UnknownError" },
      "Failed to unlink temporary upload file",
    );
  }
}

export function createJudgmentService({
  prisma,
  env,
  logger,
  storage,
  aiClient,
  queues,
}: JudgmentServiceDeps) {
  const maxUploadBytes = env.MAX_UPLOAD_MB * 1024 * 1024;

  return {
    async uploadJudgment({
      userId,
      file,
      requestId,
      ipAddress,
    }: {
      userId: string;
      file: Express.Multer.File;
      requestId: string;
      ipAddress: string | null;
    }) {
      const safeFilename = sanitizeUploadFilename(file.originalname);
      let s3Uploaded = false;
      const judgmentId = crypto.randomUUID();
      const objectKey = storage.buildObjectKey(userId, judgmentId);

      try {
        if (!isPdfFilenameAndMimeValid(file.originalname, file.mimetype)) {
          throw new AppError(
            422,
            "INVALID_FILE_TYPE",
            "Only valid PDF files (.pdf, application/pdf) are accepted",
          );
        }

        const inspected = await inspectTempPdfFile(file.path);
        if (inspected.fileSizeBytes > maxUploadBytes) {
          throw new AppError(
            413,
            "FILE_TOO_LARGE",
            `PDF file exceeds maximum upload limit of ${env.MAX_UPLOAD_MB} MB`,
          );
        }
        if (!inspected.hasPdfHeader || inspected.fileSizeBytes === 0) {
          throw new AppError(
            422,
            "INVALID_PDF",
            "Invalid PDF file: missing %PDF- header or empty content",
          );
        }

        const duplicate = await prisma.judgment.findUnique({
          where: {
            userId_sha256Checksum: {
              userId,
              sha256Checksum: inspected.sha256Checksum,
            },
          },
          select: { id: true },
        });
        if (duplicate) {
          throw new AppError(
            409,
            "DUPLICATE_JUDGMENT",
            "This PDF already exists in your judgment library",
            { existingJudgmentId: duplicate.id },
          );
        }

        const validation = await aiClient.validatePdf({
          filePath: file.path,
          filename: safeFilename,
          requestId,
        });
        if (validation.pageCount > env.MAX_PDF_PAGES) {
          throw new AppError(
            422,
            "PDF_PAGE_LIMIT_EXCEEDED",
            `PDF page count (${validation.pageCount}) exceeds limit of ${env.MAX_PDF_PAGES}`,
            { page_count: validation.pageCount, max_pdf_pages: env.MAX_PDF_PAGES },
          );
        }

        await storage.uploadPdfFromFile(file.path, objectKey);
        s3Uploaded = true;

        let txResult: { judgment: Judgment; job: IngestionJob; outboxId: string };
        try {
          txResult = await prisma.$transaction(async (tx) => {
            const judgment = await tx.judgment.create({
              data: {
                id: judgmentId,
                userId,
                visibility: "PRIVATE",
                status: "QUEUED",
                originalFilename: safeFilename,
                mimeType: "application/pdf",
                fileSizeBytes: inspected.fileSizeBytes,
                sha256Checksum: inspected.sha256Checksum,
                objectKey,
                pageCount: validation.pageCount,
                embeddingProvider: env.EMBEDDING_PROVIDER,
                embeddingModel: env.EMBEDDING_MODEL,
                embeddingModelVersion: env.EMBEDDING_MODEL_VERSION,
                embeddingDimensions: env.EMBEDDING_DIM,
              },
            });

            const job = await tx.ingestionJob.create({
              data: {
                judgmentId: judgment.id,
                userId,
                stage: "QUEUED",
                status: "QUEUED",
                progressPercent: 0,
                attemptCount: 1,
                requestId,
              },
            });

            const outbox = await tx.outboxEvent.create({
              data: {
                eventType: "INGEST_JUDGMENT",
                status: "PENDING",
                judgmentId: judgment.id,
                userId,
                objectKey,
                nextRetryAt: new Date(Date.now() + 2_000),
                payloadJson: {
                  judgmentId: judgment.id,
                  ingestionJobId: job.id,
                  userId,
                  objectKey,
                  requestId,
                },
              },
              select: { id: true },
            });

            await recordAuditEntry(tx, {
              actorUserId: userId,
              action: "JUDGMENT_UPLOADED",
              resourceType: "judgment",
              resourceId: judgment.id,
              ipAddress,
              requestId,
              metadata: {
                fileSizeBytes: inspected.fileSizeBytes,
                pageCount: validation.pageCount,
                sha256Checksum: inspected.sha256Checksum,
              },
            });

            return { judgment, job, outboxId: outbox.id };
          });
        } catch (dbError) {
          if (s3Uploaded) {
            try {
              await storage.deleteObjectBestEffort(objectKey);
            } catch {
              try {
                await queues.enqueueStorageCleanup(
                  { objectKey, userId, judgmentId, requestId },
                  `rollback_${judgmentId}`,
                );
              } catch (cleanupErr) {
                logger.error(
                  {
                    judgmentId,
                    errorName:
                      cleanupErr instanceof Error ? cleanupErr.name : "UnknownError",
                  },
                  "Failed to enqueue compensating S3 cleanup after DB error",
                );
              }
            }
          }

          if (isUniqueConstraintError(dbError)) {
            const raceExisting = await prisma.judgment.findUnique({
              where: {
                userId_sha256Checksum: {
                  userId,
                  sha256Checksum: inspected.sha256Checksum,
                },
              },
              select: { id: true },
            });
            throw new AppError(
              409,
              "DUPLICATE_JUDGMENT",
              "This PDF already exists in your judgment library",
              raceExisting ? { existingJudgmentId: raceExisting.id } : undefined,
            );
          }

          throw dbError;
        }

        // Fast-path BullMQ dispatch; if Redis blips, committed Judgment + PENDING OutboxEvent survive.
        let finalJob = txResult.job;
        try {
          const { bullmqJobId } = await queues.enqueueIngestion(
            {
              judgmentId: txResult.judgment.id,
              ingestionJobId: txResult.job.id,
              userId,
              objectKey,
              requestId,
            },
            1,
          );
          const [, updatedJob] = await prisma.$transaction([
            prisma.outboxEvent.update({
              where: { id: txResult.outboxId },
              data: { status: "DISPATCHED", dispatchedAt: new Date(), lastError: null },
            }),
            prisma.ingestionJob.update({
              where: { id: txResult.job.id },
              data: { bullmqJobId },
            }),
          ]);
          finalJob = updatedJob;
        } catch (queueError) {
          const errorName = queueError instanceof Error ? queueError.name : "UnknownError";
          logger.warn(
            {
              judgmentId: txResult.judgment.id,
              outboxEventId: txResult.outboxId,
              requestId,
              errorName,
            },
            "Immediate BullMQ dispatch failed after DB commit; retaining PENDING outbox event",
          );
          await prisma.outboxEvent
            .update({
              where: { id: txResult.outboxId },
              data: { lastError: errorName },
            })
            .catch(() => undefined);
        }

        return {
          judgment: serializeJudgment(txResult.judgment),
          job: serializeIngestionJob(finalJob),
        };
      } finally {
        await unlinkTempFileSafe(file.path, logger);
      }
    },

    async listJudgments({
      userId,
      page,
      limit,
      status,
    }: {
      userId: string;
      page: number;
      limit: number;
      status?: Judgment["status"] | undefined;
    }) {
      const where: Prisma.JudgmentWhereInput = {
        userId,
        ...(status !== undefined ? { status } : {}),
      };

      const [rows, total] = await Promise.all([
        prisma.judgment.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.judgment.count({ where }),
      ]);

      return {
        items: rows.map(serializeJudgment),
        total,
        page,
        limit,
      };
    },

    async listJudgmentChunks({
      userId,
      judgmentId,
      page,
      limit,
    }: {
      userId: string;
      judgmentId: string;
      page: number;
      limit: number;
    }) {
      const judgment = await prisma.judgment.findFirst({
        where: { id: judgmentId, userId },
        select: { id: true, caseTitle: true, originalFilename: true },
      });
      if (!judgment) {
        throw new AppError(404, "NOT_FOUND", "Judgment not found");
      }

      const [items, total] = await Promise.all([
        prisma.judgmentChunk.findMany({
          where: { judgmentId: judgment.id, userId },
          orderBy: { chunkIndex: "asc" },
          skip: (page - 1) * limit,
          take: limit,
          select: {
            id: true,
            judgmentId: true,
            chunkIndex: true,
            content: true,
            sectionLabel: true,
            paragraphStart: true,
            paragraphEnd: true,
            pageStart: true,
            pageEnd: true,
            charStart: true,
            charEnd: true,
          },
        }),
        prisma.judgmentChunk.count({
          where: { judgmentId: judgment.id, userId },
        }),
      ]);

      return {
        judgmentId: judgment.id,
        caseTitle: judgment.caseTitle ?? judgment.originalFilename,
        items,
        total,
        page,
        limit,
      };
    },

    async getJudgmentDetail({ userId, judgmentId }: { userId: string; judgmentId: string }) {
      const judgment = await prisma.judgment.findFirst({
        where: { id: judgmentId, userId },
      });
      if (!judgment) {
        throw new AppError(404, "NOT_FOUND", "Judgment not found");
      }

      const [latestJob, chunkCount] = await Promise.all([
        prisma.ingestionJob.findFirst({
          where: { judgmentId: judgment.id, userId },
          orderBy: { createdAt: "desc" },
        }),
        prisma.judgmentChunk.count({
          where: { judgmentId: judgment.id, userId },
        }),
      ]);

      return {
        judgment: serializeJudgment(judgment),
        latestJob: latestJob ? serializeIngestionJob(latestJob) : null,
        chunkCount,
        extractionSummary: judgment.extractionSummaryJson,
      };
    },

    async getJudgmentStatus({ userId, judgmentId }: { userId: string; judgmentId: string }) {
      const judgment = await prisma.judgment.findFirst({
        where: { id: judgmentId, userId },
        select: {
          id: true,
          status: true,
          errorCode: true,
          errorMessage: true,
          updatedAt: true,
        },
      });
      if (!judgment) {
        throw new AppError(404, "NOT_FOUND", "Judgment not found");
      }

      const latestJob = await prisma.ingestionJob.findFirst({
        where: { judgmentId: judgment.id, userId },
        orderBy: { createdAt: "desc" },
      });

      return {
        judgmentId: judgment.id,
        status: judgment.status,
        errorCode: judgment.errorCode,
        errorMessage: judgment.errorMessage,
        updatedAt: judgment.updatedAt.toISOString(),
        latestJob: latestJob ? serializeIngestionJob(latestJob) : null,
      };
    },

    async updateJudgmentMetadata({
      userId,
      judgmentId,
      input,
      requestId,
      ipAddress,
    }: {
      userId: string;
      judgmentId: string;
      input: UpdateJudgmentMetadataInput;
      requestId: string;
      ipAddress: string | null;
    }) {
      const updated = await prisma.$transaction(async (tx) => {
        const existing = await tx.judgment.findFirst({
          where: { id: judgmentId, userId },
        });
        if (!existing) {
          throw new AppError(404, "NOT_FOUND", "Judgment not found");
        }

        const existingConfidence =
          existing.metadataConfidenceJson &&
          typeof existing.metadataConfidenceJson === "object" &&
          !Array.isArray(existing.metadataConfidenceJson)
            ? { ...(existing.metadataConfidenceJson as Record<string, unknown>) }
            : {};

        const updatedFields: string[] = [];
        const stampManual = (fieldKey: string) => {
          updatedFields.push(fieldKey);
          existingConfidence[fieldKey] = { confidence: 1.0, source: "manual" };
        };

        const data: Prisma.JudgmentUpdateInput = {};
        if (input.caseTitle !== undefined) {
          data.caseTitle = input.caseTitle;
          stampManual("case_title");
        }
        if (input.courtName !== undefined) {
          data.courtName = input.courtName;
          stampManual("court_name");
        }
        if (input.caseNumber !== undefined) {
          data.caseNumber = input.caseNumber;
          stampManual("case_number");
        }
        if (input.judgmentDate !== undefined) {
          data.judgmentDate =
            input.judgmentDate === null ? null : new Date(`${input.judgmentDate}T00:00:00.000Z`);
          stampManual("judgment_date");
        }
        if (input.neutralCitation !== undefined) {
          data.neutralCitation = input.neutralCitation;
          stampManual("neutral_citation");
        }
        if (input.judges !== undefined) {
          data.judgesJson = input.judges as Prisma.InputJsonValue;
          stampManual("judges");
        }
        if (input.parties !== undefined) {
          data.partiesJson =
            input.parties === null ? Prisma.DbNull : (input.parties as Prisma.InputJsonValue);
          stampManual("parties");
        }
        if (input.statutes !== undefined) {
          data.statutesJson = input.statutes as Prisma.InputJsonValue;
          stampManual("statutes");
        }
        data.metadataConfidenceJson = existingConfidence as Prisma.InputJsonValue;

        const saved = await tx.judgment.update({
          where: { id: existing.id },
          data,
        });

        await recordAuditEntry(tx, {
          actorUserId: userId,
          action: "JUDGMENT_METADATA_UPDATED",
          resourceType: "judgment",
          resourceId: saved.id,
          ipAddress,
          requestId,
          metadata: { updatedFields },
        });

        return saved;
      });

      return { judgment: serializeJudgment(updated) };
    },

    async getJudgmentFile({
      userId,
      judgmentId,
    }: {
      userId: string;
      judgmentId: string;
    }): Promise<{
      originalFilename: string;
      objectStream: JudgmentObjectStream;
    }> {
      const judgment = await prisma.judgment.findFirst({
        where: { id: judgmentId, userId },
        select: {
          id: true,
          userId: true,
          objectKey: true,
          originalFilename: true,
        },
      });
      if (!judgment) {
        throw new AppError(404, "NOT_FOUND", "Judgment not found");
      }

      storage.assertOwnedObjectKey(judgment.objectKey, userId, judgment.id);
      const objectStream = await storage.getObjectStream(judgment.objectKey);
      return {
        originalFilename: judgment.originalFilename,
        objectStream,
      };
    },

    async retryJudgment({
      userId,
      judgmentId,
      requestId,
      ipAddress,
    }: {
      userId: string;
      judgmentId: string;
      requestId: string;
      ipAddress: string | null;
    }) {
      const txResult = await prisma.$transaction(async (tx) => {
        const existing = await tx.judgment.findFirst({
          where: { id: judgmentId, userId },
          select: { id: true, objectKey: true, status: true },
        });
        if (!existing) {
          throw new AppError(404, "NOT_FOUND", "Judgment not found");
        }

        const transition = await tx.judgment.updateMany({
          where: { id: existing.id, userId, status: "FAILED" },
          data: {
            status: "QUEUED",
            errorCode: null,
            errorMessage: null,
          },
        });
        if (transition.count === 0) {
          throw new AppError(
            409,
            "INVALID_STATE_TRANSITION",
            "Only failed judgments can be retried",
          );
        }

        const previousJobCount = await tx.ingestionJob.count({
          where: { judgmentId: existing.id },
        });
        const attemptCount = previousJobCount + 1;

        const job = await tx.ingestionJob.create({
          data: {
            judgmentId: existing.id,
            userId,
            stage: "QUEUED",
            status: "QUEUED",
            progressPercent: 0,
            attemptCount,
            requestId,
          },
        });

        const outbox = await tx.outboxEvent.create({
          data: {
            eventType: "INGEST_JUDGMENT",
            status: "PENDING",
            judgmentId: existing.id,
            userId,
            objectKey: existing.objectKey,
            nextRetryAt: new Date(Date.now() + 2_000),
            payloadJson: {
              judgmentId: existing.id,
              ingestionJobId: job.id,
              userId,
              objectKey: existing.objectKey,
              attemptCount,
              requestId,
            },
          },
          select: { id: true },
        });

        const updatedJudgment = await tx.judgment.findUniqueOrThrow({
          where: { id: existing.id },
        });

        await recordAuditEntry(tx, {
          actorUserId: userId,
          action: "JUDGMENT_RETRY_REQUESTED",
          resourceType: "judgment",
          resourceId: existing.id,
          ipAddress,
          requestId,
          metadata: { attemptCount },
        });

        return {
          judgment: updatedJudgment,
          job,
          outboxId: outbox.id,
          attemptCount,
          objectKey: existing.objectKey,
        };
      });

      let finalJob = txResult.job;
      try {
        const { bullmqJobId } = await queues.enqueueIngestion(
          {
            judgmentId: txResult.judgment.id,
            ingestionJobId: txResult.job.id,
            userId,
            objectKey: txResult.objectKey,
            requestId,
          },
          txResult.attemptCount,
        );
        const [, updatedJob] = await prisma.$transaction([
          prisma.outboxEvent.update({
            where: { id: txResult.outboxId },
            data: { status: "DISPATCHED", dispatchedAt: new Date(), lastError: null },
          }),
          prisma.ingestionJob.update({
            where: { id: txResult.job.id },
            data: { bullmqJobId },
          }),
        ]);
        finalJob = updatedJob;
      } catch (queueError) {
        const errorName = queueError instanceof Error ? queueError.name : "UnknownError";
        logger.warn(
          {
            judgmentId: txResult.judgment.id,
            outboxEventId: txResult.outboxId,
            requestId,
            errorName,
          },
          "Immediate BullMQ retry dispatch failed after DB commit; retaining PENDING outbox event",
        );
        await prisma.outboxEvent
          .update({
            where: { id: txResult.outboxId },
            data: { lastError: errorName },
          })
          .catch(() => undefined);
      }

      return {
        judgment: serializeJudgment(txResult.judgment),
        job: serializeIngestionJob(finalJob),
      };
    },

    async deleteJudgment({
      userId,
      judgmentId,
      requestId,
      ipAddress,
    }: {
      userId: string;
      judgmentId: string;
      requestId: string;
      ipAddress: string | null;
    }) {
      const deletedTx = await prisma.$transaction(async (tx) => {
        const existing = await tx.judgment.findFirst({
          where: { id: judgmentId, userId },
          select: { id: true, objectKey: true },
        });
        if (!existing) {
          throw new AppError(404, "NOT_FOUND", "Judgment not found");
        }

        storage.assertOwnedObjectKey(existing.objectKey, userId, existing.id);

        const jobs = await tx.ingestionJob.findMany({
          where: { judgmentId: existing.id },
          select: { attemptCount: true },
        });
        const maxAttempt = jobs.reduce((max, j) => Math.max(max, j.attemptCount), 1);

        await tx.judgment.delete({
          where: { id: existing.id },
        });

        const outbox = await tx.outboxEvent.create({
          data: {
            eventType: "DELETE_S3_OBJECT",
            status: "PENDING",
            judgmentId: existing.id,
            userId,
            objectKey: existing.objectKey,
            payloadJson: {
              objectKey: existing.objectKey,
              userId,
              judgmentId: existing.id,
              requestId,
            },
          },
          select: { id: true },
        });

        await recordAuditEntry(tx, {
          actorUserId: userId,
          action: "JUDGMENT_DELETED",
          resourceType: "judgment",
          resourceId: existing.id,
          ipAddress,
          requestId,
        });

        return {
          judgmentId: existing.id,
          objectKey: existing.objectKey,
          outboxId: outbox.id,
          maxAttempt,
        };
      });

      await queues.removeQueuedIngestion(deletedTx.judgmentId, deletedTx.maxAttempt);

      try {
        await storage.deleteObjectBestEffort(deletedTx.objectKey);
        await prisma.outboxEvent.update({
          where: { id: deletedTx.outboxId },
          data: { status: "DISPATCHED", dispatchedAt: new Date(), lastError: null },
        });
      } catch (storageError) {
        const errorName =
          storageError instanceof Error ? storageError.name : "UnknownError";
        await prisma.outboxEvent
          .update({
            where: { id: deletedTx.outboxId },
            data: { lastError: errorName },
          })
          .catch(() => undefined);

        try {
          await queues.enqueueStorageCleanup(
            {
              objectKey: deletedTx.objectKey,
              userId,
              judgmentId: deletedTx.judgmentId,
              requestId,
            },
            deletedTx.outboxId,
          );
        } catch (queueError) {
          logger.warn(
            {
              judgmentId: deletedTx.judgmentId,
              outboxEventId: deletedTx.outboxId,
              errorName: queueError instanceof Error ? queueError.name : "UnknownError",
            },
            "Failed to enqueue storage-cleanup after transient S3 delete failure; retaining PENDING outbox",
          );
        }
      }

      return {
        deleted: true,
        judgmentId: deletedTx.judgmentId,
      };
    },
  };
}
