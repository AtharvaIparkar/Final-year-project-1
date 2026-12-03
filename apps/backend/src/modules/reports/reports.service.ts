import { createHash, randomUUID } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { ResearchReport } from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { createS3Client } from "../../lib/s3.js";
import { AppError } from "../../middleware/error-handler.js";
import { recordAuditEntry, recordAuditSafe } from "../audit/audit.service.js";
import { renderMarkdownToPdfBuffer } from "./pdf-writer.js";
import type { ExportReportInput } from "./reports.schemas.js";

export interface PublicReportDto {
  id: string;
  workspaceId: string | null;
  title: string;
  format: string;
  byteSize: number | null;
  checksumSha256: string | null;
  createdAt: string;
  updatedAt: string;
}

function serializeReport(row: ResearchReport): PublicReportDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    format: row.format,
    byteSize: row.byteSize,
    checksumSha256: row.checksumSha256,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toSafeFilename(title: string, ext: "pdf" | "md"): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "legal-research-report"}.${ext}`;
}

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (!body) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  const streamObj = body as { transformToByteArray?: () => Promise<Uint8Array> };
  if (typeof streamObj.transformToByteArray === "function") {
    return Buffer.from(await streamObj.transformToByteArray());
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function createReportsService({
  prisma,
  env,
  logger,
  s3Client,
}: {
  prisma: AppPrismaClient;
  env: AppEnv;
  logger: Logger;
  s3Client?: S3Client | undefined;
}) {
  const s3 = s3Client ?? createS3Client(env);

  async function assembleReportMarkdown(userId: string, input: ExportReportInput): Promise<string> {
    const sections: string[] = [
      `# ${input.title}`,
      `Generated: ${new Date().toISOString()}`,
      "",
    ];

    if (input.workspaceId) {
      const workspace = await prisma.workspace.findFirst({
        where: { id: input.workspaceId, userId },
        include: {
          workspaceJudgments: {
            include: {
              judgment: {
                select: {
                  id: true,
                  caseTitle: true,
                  originalFilename: true,
                  courtName: true,
                  neutralCitation: true,
                  caseNumber: true,
                },
              },
            },
          },
        },
      });
      if (!workspace) {
        throw new AppError(404, "NOT_FOUND", "Workspace not found");
      }
      sections.push(`## Workspace: ${workspace.name}`);
      if (workspace.description) {
        sections.push(workspace.description);
      }
      if (workspace.workspaceJudgments.length > 0) {
        sections.push("### Attached Judgments");
        for (const item of workspace.workspaceJudgments) {
          const j = item.judgment;
          const label = [j.caseTitle ?? j.originalFilename, j.courtName, j.neutralCitation]
            .filter(Boolean)
            .join(" | ");
          sections.push(`- ${label}`);
        }
      }
      sections.push("");
    }

    if (input.summaryJudgmentId) {
      const judgment = await prisma.judgment.findFirst({
        where: { id: input.summaryJudgmentId, userId },
        include: {
          summary: true,
          legalEntities: { orderBy: [{ entityType: "asc" }, { name: "asc" }], take: 25 },
          timelineEvents: { orderBy: [{ sortOrder: "asc" }, { eventDate: "asc" }], take: 25 },
        },
      });
      if (!judgment) {
        throw new AppError(404, "NOT_FOUND", "Summary judgment not found");
      }
      const docTitle = judgment.caseTitle ?? judgment.originalFilename;
      sections.push(`## Judgment Analysis: ${docTitle}`);
      if (judgment.summary) {
        const s = judgment.summary;
        const issues = Array.isArray(s.issuesJson) ? (s.issuesJson as string[]) : [];
        sections.push(`### Facts\n${s.facts}\n`);
        if (issues.length > 0) {
          sections.push(`### Issues Framed\n${issues.map((item) => `- ${item}`).join("\n")}\n`);
        }
        sections.push(`### Holding\n${s.holding}\n`);
        sections.push(`### Ratio Decidendi\n${s.ratioDecidendi}\n`);
        sections.push(`Verification Status: ${s.verificationStatus} (${s.provider}/${s.model})\n`);
      }
      if (judgment.legalEntities.length > 0) {
        sections.push("### Extracted Legal Entities");
        for (const ent of judgment.legalEntities) {
          sections.push(`- [${ent.entityType}] ${ent.name}${ent.verified ? " (verified)" : ""}`);
        }
        sections.push("");
      }
      if (judgment.timelineEvents.length > 0) {
        sections.push("### Chronological Case Timeline");
        for (const ev of judgment.timelineEvents) {
          sections.push(`- ${ev.eventDate}: ${ev.title} - ${ev.description}`);
        }
        sections.push("");
      }
    }

    if (input.judgmentIds && input.judgmentIds.length > 0) {
      const uniqueIds = Array.from(new Set(input.judgmentIds));
      const judgments = await prisma.judgment.findMany({
        where: { id: { in: uniqueIds }, userId },
        select: {
          id: true,
          originalFilename: true,
          caseTitle: true,
          courtName: true,
          caseNumber: true,
          neutralCitation: true,
        },
      });
      if (judgments.length !== uniqueIds.length) {
        throw new AppError(404, "NOT_FOUND", "One or more selected judgments were not found");
      }
      sections.push("## Selected Authorities");
      for (const j of judgments) {
        sections.push(
          `- ${j.caseTitle ?? j.originalFilename} (${j.courtName ?? "Court unspecified"}${j.neutralCitation ? `, ${j.neutralCitation}` : ""})`,
        );
      }
      sections.push("");
    }

    if (input.chatSessionId) {
      const session = await prisma.chatSession.findFirst({
        where: { id: input.chatSessionId, userId },
        include: {
          messages: {
            orderBy: { createdAt: "asc" },
            include: { citations: true },
          },
        },
      });
      if (!session) {
        throw new AppError(404, "NOT_FOUND", "Chat session not found");
      }
      sections.push(`## Research Q&A Transcript: ${session.title}`);
      for (const msg of session.messages) {
        sections.push(`### ${msg.role}`);
        sections.push(msg.content);
        if (input.includeCitations && msg.citations.length > 0) {
          sections.push("Citations:");
          for (const cit of msg.citations) {
            sections.push(
              `- [${cit.verified ? "VERIFIED" : "UNVERIFIED"}]${cit.pageStart ? ` p.${cit.pageStart}` : ""}: "${cit.quotedText}"`,
            );
          }
        }
        sections.push("");
      }
    }

    if (input.customNotes) {
      sections.push("## Synthesis & Counsel Notes");
      sections.push(input.customNotes);
      sections.push("");
    }

    sections.push("---");
    sections.push(
      "Prepared via Legal Research Assistant. Verify all cited judgments and statutory provisions against official court reporters.",
    );
    return sections.join("\n");
  }

  return {
    async listReports(userId: string) {
      const rows = await prisma.researchReport.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
      });
      return {
        items: rows.map(serializeReport),
        total: rows.length,
      };
    },

    async exportReport({
      userId,
      input,
      requestId,
      ipAddress,
    }: {
      userId: string;
      input: ExportReportInput;
      requestId: string;
      ipAddress: string | null;
    }) {
      const reportId = randomUUID();
      const markdown = await assembleReportMarkdown(userId, input);
      let s3ObjectKey: string | null = null;
      let payloadBuffer: Buffer = Buffer.from(markdown, "utf8");

      if (input.format === "PDF") {
        payloadBuffer = renderMarkdownToPdfBuffer(markdown, input.title);
        s3ObjectKey = `users/${userId}/reports/${reportId}.pdf`;
        await s3.send(
          new PutObjectCommand({
            Bucket: env.S3_BUCKET,
            Key: s3ObjectKey,
            Body: payloadBuffer,
            ContentType: "application/pdf",
          }),
        );
      }

      const checksumSha256 = createHash("sha256").update(payloadBuffer).digest("hex");
      const saved = await prisma.$transaction(async (tx) => {
        const created = await tx.researchReport.create({
          data: {
            id: reportId,
            userId,
            workspaceId: input.workspaceId ?? null,
            title: input.title,
            format: input.format,
            contentMarkdown: markdown,
            s3ObjectKey,
            byteSize: payloadBuffer.length,
            checksumSha256,
          },
        });

        await recordAuditEntry(tx, {
          actorUserId: userId,
          action: "REPORT_EXPORTED",
          resourceType: "research_report",
          resourceId: created.id,
          ipAddress,
          requestId,
          metadata: {
            format: input.format,
            byteSize: payloadBuffer.length,
          },
        });
        return created;
      });

      return {
        report: serializeReport(saved),
        contentMarkdown: input.format === "MARKDOWN" ? markdown : undefined,
      };
    },

    async downloadReport({ userId, reportId }: { userId: string; reportId: string }) {
      const report = await prisma.researchReport.findFirst({
        where: { id: reportId, userId },
      });
      if (!report) {
        throw new AppError(404, "NOT_FOUND", "Research report not found");
      }

      if (report.format === "MARKDOWN") {
        return {
          filename: toSafeFilename(report.title, "md"),
          mimeType: "text/markdown; charset=utf-8",
          buffer: Buffer.from(report.contentMarkdown, "utf8"),
        };
      }

      if (!report.s3ObjectKey) {
        throw new AppError(404, "NOT_FOUND", "Report PDF object is missing");
      }

      const obj = await s3.send(
        new GetObjectCommand({
          Bucket: env.S3_BUCKET,
          Key: report.s3ObjectKey,
        }),
      );
      const buffer = await streamToBuffer(obj.Body);
      return {
        filename: toSafeFilename(report.title, "pdf"),
        mimeType: "application/pdf",
        buffer,
      };
    },

    async deleteReport({
      userId,
      reportId,
      requestId,
      ipAddress,
    }: {
      userId: string;
      reportId: string;
      requestId: string;
      ipAddress: string | null;
    }) {
      const report = await prisma.researchReport.findFirst({
        where: { id: reportId, userId },
        select: { id: true, s3ObjectKey: true },
      });
      if (!report) {
        throw new AppError(404, "NOT_FOUND", "Research report not found");
      }

      if (report.s3ObjectKey) {
        try {
          await s3.send(
            new DeleteObjectCommand({
              Bucket: env.S3_BUCKET,
              Key: report.s3ObjectKey,
            }),
          );
        } catch {
          // Non-fatal best-effort cleanup if storage object already missing
        }
      }

      await prisma.researchReport.delete({ where: { id: report.id } });
      await recordAuditSafe(prisma, logger, {
        actorUserId: userId,
        action: "REPORT_DELETED",
        resourceType: "research_report",
        resourceId: report.id,
        ipAddress,
        requestId,
      });

      return { deleted: true, reportId: report.id };
    },
  };
}
