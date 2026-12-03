import { HeadBucketCommand, type S3Client } from "@aws-sdk/client-s3";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { JudgmentStatus, Prisma, Role } from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { AppError } from "../../middleware/error-handler.js";
import { recordAuditEntry } from "../audit/audit.service.js";
import { type IngestionQueues } from "../ingestion/ingestion.queue.js";
import { sanitizeAiErrorMessage } from "../judgments/judgment.ai-client.js";

const SECRET_FIELD_NAMES = new Set([
  "password",
  "passwordHash",
  "token",
  "accessToken",
  "refreshToken",
  "apiKey",
  "secret",
  "authorization",
]);

function redactAuditMetadata(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return sanitizeAiErrorMessage(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactAuditMetadata(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELD_NAMES.has(k) || k.toLowerCase().includes("secret")) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactAuditMetadata(v);
      }
    }
    return out;
  }
  return value;
}

export function createAdminService({
  prisma,
  redis,
  s3,
  env,
  logger,
  queues,
}: {
  prisma: AppPrismaClient;
  redis: Redis;
  s3: S3Client;
  env: AppEnv;
  logger: Logger;
  queues: IngestionQueues;
}) {
  return {
    async listUsers(params: {
      page: number;
      limit: number;
      search?: string | undefined;
      role?: Role | undefined;
    }) {
      const where: Prisma.UserWhereInput = {
        ...(params.role ? { role: params.role } : {}),
        ...(params.search
          ? {
              OR: [
                { email: { contains: params.search, mode: "insensitive" } },
                { fullName: { contains: params.search, mode: "insensitive" } },
              ],
            }
          : {}),
      };

      const [items, total] = await Promise.all([
        prisma.user.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (params.page - 1) * params.limit,
          take: params.limit,
          select: {
            id: true,
            email: true,
            fullName: true,
            role: true,
            isActive: true,
            createdAt: true,
            updatedAt: true,
            _count: { select: { judgments: true, workspaces: true } },
          },
        }),
        prisma.user.count({ where }),
      ]);

      return {
        items: items.map((u) => ({
          id: u.id,
          email: u.email,
          fullName: u.fullName,
          role: u.role,
          isActive: u.isActive,
          judgmentCount: u._count.judgments,
          workspaceCount: u._count.workspaces,
          createdAt: u.createdAt.toISOString(),
          updatedAt: u.updatedAt.toISOString(),
        })),
        total,
        page: params.page,
        limit: params.limit,
      };
    },

    async updateUser({
      actorUserId,
      targetUserId,
      input,
      requestId,
      ipAddress,
    }: {
      actorUserId: string;
      targetUserId: string;
      input: { role?: Role | undefined; isActive?: boolean | undefined };
      requestId: string;
      ipAddress: string | null;
    }) {
      const existing = await prisma.user.findUnique({
        where: { id: targetUserId },
        select: { id: true, email: true, fullName: true, role: true, isActive: true },
      });
      if (!existing) {
        throw new AppError(404, "NOT_FOUND", "User not found");
      }

      if (actorUserId === targetUserId) {
        if (input.isActive === false) {
          throw new AppError(
            400,
            "CANNOT_DEACTIVATE_SELF",
            "Administrators cannot deactivate their own active account",
          );
        }
        if (input.role && input.role !== "ADMIN") {
          throw new AppError(
            400,
            "CANNOT_DEMOTE_SELF",
            "Administrators cannot remove their own ADMIN role",
          );
        }
      }

      const updated = await prisma.$transaction(async (tx) => {
        const userRow = await tx.user.update({
          where: { id: targetUserId },
          data: {
            ...(input.role !== undefined ? { role: input.role } : {}),
            ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          },
          select: {
            id: true,
            email: true,
            fullName: true,
            role: true,
            isActive: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        if (input.isActive === false) {
          await tx.refreshSession.updateMany({
            where: { userId: targetUserId, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        }

        await recordAuditEntry(tx, {
          actorUserId,
          action: "ADMIN_USER_UPDATED",
          resourceType: "user",
          resourceId: targetUserId,
          ipAddress,
          requestId,
          metadata: {
            previousRole: existing.role,
            newRole: userRow.role,
            previousIsActive: existing.isActive,
            newIsActive: userRow.isActive,
          },
        });

        return userRow;
      });

      return {
        user: {
          id: updated.id,
          email: updated.email,
          fullName: updated.fullName,
          role: updated.role,
          isActive: updated.isActive,
          createdAt: updated.createdAt.toISOString(),
          updatedAt: updated.updatedAt.toISOString(),
        },
      };
    },

    async listJobs(params: {
      page: number;
      limit: number;
      status?: JudgmentStatus | undefined;
    }) {
      const where: Prisma.IngestionJobWhereInput = params.status ? { status: params.status } : {};

      const [rows, total] = await Promise.all([
        prisma.ingestionJob.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (params.page - 1) * params.limit,
          take: params.limit,
          include: {
            user: { select: { id: true, email: true, fullName: true } },
            judgment: {
              select: { id: true, originalFilename: true, caseTitle: true, status: true },
            },
          },
        }),
        prisma.ingestionJob.count({ where }),
      ]);

      return {
        items: rows.map((job) => ({
          id: job.id,
          judgmentId: job.judgmentId,
          userId: job.userId,
          userEmail: job.user.email,
          judgmentTitle: job.judgment.caseTitle ?? job.judgment.originalFilename,
          judgmentStatus: job.judgment.status,
          stage: job.stage,
          status: job.status,
          progressPercent: job.progressPercent,
          attemptCount: job.attemptCount,
          errorCode: job.errorCode,
          errorMessage: job.errorMessage ? sanitizeAiErrorMessage(job.errorMessage) : null,
          createdAt: job.createdAt.toISOString(),
          updatedAt: job.updatedAt.toISOString(),
        })),
        total,
        page: params.page,
        limit: params.limit,
      };
    },

    async retryJob({
      actorUserId,
      jobId,
      requestId,
      ipAddress,
    }: {
      actorUserId: string;
      jobId: string;
      requestId: string;
      ipAddress: string | null;
    }) {
      const existing = await prisma.ingestionJob.findUnique({
        where: { id: jobId },
        include: {
          judgment: {
            select: { id: true, userId: true, objectKey: true, status: true },
          },
        },
      });
      if (!existing) {
        throw new AppError(404, "NOT_FOUND", "Ingestion job not found");
      }
      if (existing.judgment.status === "COMPLETED") {
        throw new AppError(
          409,
          "JOB_ALREADY_COMPLETED",
          "Cannot retry an already completed judgment ingestion",
        );
      }

      const result = await prisma.$transaction(async (tx) => {
        await tx.judgment.update({
          where: { id: existing.judgment.id },
          data: { status: "QUEUED", errorCode: null, errorMessage: null },
        });

        const nextJob = await tx.ingestionJob.create({
          data: {
            judgmentId: existing.judgment.id,
            userId: existing.judgment.userId,
            stage: "QUEUED",
            status: "QUEUED",
            progressPercent: 0,
            attemptCount: existing.attemptCount + 1,
            requestId,
          },
        });

        const outbox = await tx.outboxEvent.create({
          data: {
            eventType: "INGEST_JUDGMENT",
            status: "PENDING",
            judgmentId: existing.judgment.id,
            userId: existing.judgment.userId,
            objectKey: existing.judgment.objectKey,
            nextRetryAt: new Date(Date.now() + 2_000),
            payloadJson: {
              judgmentId: existing.judgment.id,
              ingestionJobId: nextJob.id,
              userId: existing.judgment.userId,
              objectKey: existing.judgment.objectKey,
              requestId,
            },
          },
        });

        await recordAuditEntry(tx, {
          actorUserId,
          action: "ADMIN_JOB_RETRIED",
          resourceType: "ingestion_job",
          resourceId: nextJob.id,
          ipAddress,
          requestId,
          metadata: {
            previousJobId: existing.id,
            judgmentId: existing.judgment.id,
            attemptCount: nextJob.attemptCount,
          },
        });

        return { nextJob, outbox };
      });

      try {
        const { bullmqJobId } = await queues.enqueueIngestion(
          {
            judgmentId: existing.judgment.id,
            ingestionJobId: result.nextJob.id,
            userId: existing.judgment.userId,
            objectKey: existing.judgment.objectKey,
            requestId,
          },
          result.nextJob.attemptCount,
        );
        await prisma.$transaction([
          prisma.ingestionJob.update({
            where: { id: result.nextJob.id },
            data: { bullmqJobId },
          }),
          prisma.outboxEvent.update({
            where: { id: result.outbox.id },
            data: { status: "DISPATCHED", dispatchedAt: new Date() },
          }),
        ]);
      } catch (error) {
        logger.warn(
          { err: error instanceof Error ? error.message : String(error), jobId: result.nextJob.id },
          "Admin fast-path enqueue failed; OutboxRelay retains retry duty",
        );
      }

      return {
        job: {
          id: result.nextJob.id,
          judgmentId: result.nextJob.judgmentId,
          status: result.nextJob.status,
          stage: result.nextJob.stage,
          attemptCount: result.nextJob.attemptCount,
        },
      };
    },

    async listAuditLogs(params: {
      page: number;
      limit: number;
      action?: string | undefined;
      actorUserId?: string | undefined;
    }) {
      const where: Prisma.AuditLogWhereInput = {
        ...(params.action
          ? { action: { contains: params.action, mode: "insensitive" } }
          : {}),
        ...(params.actorUserId ? { actorUserId: params.actorUserId } : {}),
      };

      const [rows, total] = await Promise.all([
        prisma.auditLog.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (params.page - 1) * params.limit,
          take: params.limit,
          include: {
            actorUser: { select: { id: true, email: true, fullName: true, role: true } },
          },
        }),
        prisma.auditLog.count({ where }),
      ]);

      return {
        items: rows.map((row) => ({
          id: row.id,
          actorUserId: row.actorUserId,
          actorEmail: row.actorUser?.email ?? null,
          actorRole: row.actorUser?.role ?? null,
          action: row.action,
          resourceType: row.resourceType,
          resourceId: row.resourceId,
          ipAddress: row.ipAddress,
          requestId: row.requestId,
          metadata: redactAuditMetadata(row.metadataJson),
          createdAt: row.createdAt.toISOString(),
        })),
        total,
        page: params.page,
        limit: params.limit,
      };
    },

    async getProvidersHealth() {
      const aiBaseUrl = env.AI_SERVICE_URL.replace(/\/+$/, "");

      const [pgStatus, redisStatus, s3Status, embeddingConfig, aiHealth] = await Promise.all([
        prisma.$queryRaw`SELECT 1`
          .then(() => "ok" as const)
          .catch(() => "error" as const),
        redis
          .ping()
          .then((res) => (res === "PONG" ? ("ok" as const) : ("error" as const)))
          .catch(() => "error" as const),
        s3
          .send(new HeadBucketCommand({ Bucket: env.S3_BUCKET }))
          .then(() => "ok" as const)
          .catch(() => "error" as const),
        prisma.embeddingIndexConfig
          .findFirst({
            where: { isActive: true },
            select: {
              provider: true,
              modelName: true,
              modelVersion: true,
              dimensions: true,
              updatedAt: true,
            },
          })
          .catch(() => null),
        fetch(`${aiBaseUrl}/health`, { signal: AbortSignal.timeout(4000) })
          .then(async (res) => {
            if (!res.ok) {
              return { reachable: false, statusCode: res.status, details: null };
            }
            const body = (await res.json()) as Record<string, unknown>;
            return {
              reachable: true,
              statusCode: res.status,
              details: redactAuditMetadata({
                status: body["status"],
                embeddingProvider: body["embedding_provider"],
                embeddingModel: body["embedding_model"],
                embeddingDim: body["embedding_dim"],
                llmProvider: body["llm_provider"],
                allowPaidFallback: body["allow_paid_fallback"],
                ocrEnabled: body["ocr_enabled"],
              }),
            };
          })
          .catch(() => ({ reachable: false, statusCode: 503, details: null })),
      ]);

      const allHealthy =
        pgStatus === "ok" && redisStatus === "ok" && s3Status === "ok" && aiHealth.reachable;

      return {
        status: allHealthy ? "healthy" : "degraded",
        checkedAt: new Date().toISOString(),
        services: {
          postgres: pgStatus,
          redis: redisStatus,
          storage: s3Status,
          aiService: aiHealth.reachable ? "ok" : "error",
        },
        embeddingConfig: embeddingConfig
          ? {
              provider: embeddingConfig.provider,
              modelName: embeddingConfig.modelName,
              modelVersion: embeddingConfig.modelVersion,
              dimensions: embeddingConfig.dimensions,
              updatedAt: embeddingConfig.updatedAt.toISOString(),
            }
          : null,
        aiServiceDetails: aiHealth.details,
      };
    },
  };
}
