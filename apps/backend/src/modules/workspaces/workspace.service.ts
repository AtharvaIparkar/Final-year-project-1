import type { Logger } from "pino";
import type { Prisma, Workspace } from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { AppError } from "../../middleware/error-handler.js";
import { recordAuditEntry } from "../audit/audit.service.js";
import type { CreateWorkspaceInput, UpdateWorkspaceInput } from "./workspace.schemas.js";

export interface PublicWorkspaceDto {
  id: string;
  name: string;
  description: string | null;
  judgmentCount: number;
  chatSessionCount: number;
  createdAt: string;
  updatedAt: string;
}

function serializeWorkspace(
  row: Workspace & {
    _count?: { workspaceJudgments: number; chatSessions: number };
  },
): PublicWorkspaceDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    judgmentCount: row._count?.workspaceJudgments ?? 0,
    chatSessionCount: row._count?.chatSessions ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createWorkspaceService({
  prisma,
  logger,
}: {
  prisma: AppPrismaClient;
  logger: Logger;
}) {
  return {
    async listWorkspaces(userId: string) {
      const rows = await prisma.workspace.findMany({
        where: { userId },
        orderBy: { updatedAt: "desc" },
        include: {
          _count: {
            select: { workspaceJudgments: true, chatSessions: true },
          },
        },
      });
      return {
        items: rows.map(serializeWorkspace),
        total: rows.length,
      };
    },

    async createWorkspace({
      userId,
      input,
      requestId,
      ipAddress,
    }: {
      userId: string;
      input: CreateWorkspaceInput;
      requestId: string;
      ipAddress: string | null;
    }) {
      const workspace = await prisma.$transaction(async (tx) => {
        const created = await tx.workspace.create({
          data: {
            userId,
            name: input.name,
            description: input.description ?? null,
          },
          include: {
            _count: {
              select: { workspaceJudgments: true, chatSessions: true },
            },
          },
        });

        await recordAuditEntry(tx, {
          actorUserId: userId,
          action: "WORKSPACE_CREATED",
          resourceType: "workspace",
          resourceId: created.id,
          ipAddress,
          requestId,
          metadata: { name: created.name },
        });

        return created;
      });

      return { workspace: serializeWorkspace(workspace) };
    },

    async getWorkspaceDetail({ userId, workspaceId }: { userId: string; workspaceId: string }) {
      const workspace = await prisma.workspace.findFirst({
        where: { id: workspaceId, userId },
        include: {
          _count: {
            select: { workspaceJudgments: true, chatSessions: true },
          },
          workspaceJudgments: {
            orderBy: { addedAt: "desc" },
            include: {
              judgment: {
                select: {
                  id: true,
                  status: true,
                  originalFilename: true,
                  caseTitle: true,
                  courtName: true,
                  caseNumber: true,
                  neutralCitation: true,
                  judgmentDate: true,
                  pageCount: true,
                },
              },
            },
          },
        },
      });
      if (!workspace) {
        throw new AppError(404, "NOT_FOUND", "Workspace not found");
      }

      return {
        workspace: serializeWorkspace(workspace),
        judgments: workspace.workspaceJudgments.map((link) => ({
          id: link.judgment.id,
          status: link.judgment.status,
          originalFilename: link.judgment.originalFilename,
          caseTitle: link.judgment.caseTitle,
          courtName: link.judgment.courtName,
          caseNumber: link.judgment.caseNumber,
          neutralCitation: link.judgment.neutralCitation,
          judgmentDate: link.judgment.judgmentDate
            ? link.judgment.judgmentDate.toISOString().slice(0, 10)
            : null,
          pageCount: link.judgment.pageCount,
          addedAt: link.addedAt.toISOString(),
        })),
      };
    },

    async updateWorkspace({
      userId,
      workspaceId,
      input,
    }: {
      userId: string;
      workspaceId: string;
      input: UpdateWorkspaceInput;
    }) {
      const existing = await prisma.workspace.findFirst({
        where: { id: workspaceId, userId },
        select: { id: true },
      });
      if (!existing) {
        throw new AppError(404, "NOT_FOUND", "Workspace not found");
      }

      const data: Prisma.WorkspaceUpdateInput = {};
      if (input.name !== undefined) {
        data.name = input.name;
      }
      if (input.description !== undefined) {
        data.description = input.description;
      }

      const updated = await prisma.workspace.update({
        where: { id: existing.id },
        data,
        include: {
          _count: {
            select: { workspaceJudgments: true, chatSessions: true },
          },
        },
      });
      return { workspace: serializeWorkspace(updated) };
    },

    async deleteWorkspace({
      userId,
      workspaceId,
      requestId,
      ipAddress,
    }: {
      userId: string;
      workspaceId: string;
      requestId: string;
      ipAddress: string | null;
    }) {
      await prisma.$transaction(async (tx) => {
        const existing = await tx.workspace.findFirst({
          where: { id: workspaceId, userId },
          select: { id: true, name: true },
        });
        if (!existing) {
          throw new AppError(404, "NOT_FOUND", "Workspace not found");
        }

        await tx.workspace.delete({ where: { id: existing.id } });
        await recordAuditEntry(tx, {
          actorUserId: userId,
          action: "WORKSPACE_DELETED",
          resourceType: "workspace",
          resourceId: existing.id,
          ipAddress,
          requestId,
          metadata: { name: existing.name },
        });
      });

      return { deleted: true, workspaceId };
    },

    async attachJudgment({
      userId,
      workspaceId,
      judgmentId,
      requestId,
      ipAddress,
    }: {
      userId: string;
      workspaceId: string;
      judgmentId: string;
      requestId: string;
      ipAddress: string | null;
    }) {
      const link = await prisma.$transaction(async (tx) => {
        const [workspace, judgment] = await Promise.all([
          tx.workspace.findFirst({ where: { id: workspaceId, userId }, select: { id: true } }),
          tx.judgment.findFirst({ where: { id: judgmentId, userId }, select: { id: true } }),
        ]);

        if (!workspace) {
          throw new AppError(404, "NOT_FOUND", "Workspace not found");
        }
        if (!judgment) {
          throw new AppError(404, "NOT_FOUND", "Judgment not found");
        }

        const upserted = await tx.workspaceJudgment.upsert({
          where: {
            workspaceId_judgmentId: { workspaceId: workspace.id, judgmentId: judgment.id },
          },
          update: {},
          create: {
            workspaceId: workspace.id,
            judgmentId: judgment.id,
          },
        });

        await tx.workspace.update({
          where: { id: workspace.id },
          data: { updatedAt: new Date() },
        });

        await recordAuditEntry(tx, {
          actorUserId: userId,
          action: "WORKSPACE_JUDGMENT_ATTACHED",
          resourceType: "workspace",
          resourceId: workspace.id,
          ipAddress,
          requestId,
          metadata: { judgmentId: judgment.id },
        });

        return upserted;
      });

      logger.debug({ workspaceId, judgmentId, linkId: link.id }, "Judgment attached to workspace");
      return { attached: true, workspaceId, judgmentId };
    },

    async detachJudgment({
      userId,
      workspaceId,
      judgmentId,
    }: {
      userId: string;
      workspaceId: string;
      judgmentId: string;
    }) {
      const workspace = await prisma.workspace.findFirst({
        where: { id: workspaceId, userId },
        select: { id: true },
      });
      if (!workspace) {
        throw new AppError(404, "NOT_FOUND", "Workspace not found");
      }

      await prisma.workspaceJudgment.deleteMany({
        where: { workspaceId: workspace.id, judgmentId },
      });
      return { detached: true, workspaceId, judgmentId };
    },
  };
}
