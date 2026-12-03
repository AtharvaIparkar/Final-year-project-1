import type { Logger } from "pino";
import type { JudgmentSummary, LegalEntity, Prisma, TimelineEvent } from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { AppError } from "../../middleware/error-handler.js";
import { recordAuditEntry, recordAuditSafe } from "../audit/audit.service.js";
import {
  sanitizeAiErrorMessage,
  type AiQaChunkContextInput,
  type JudgmentAiClient,
} from "../judgments/judgment.ai-client.js";
import type { CompareJudgmentsInput } from "./analysis.schemas.js";

export interface PublicSummaryDto {
  id: string;
  judgmentId: string;
  facts: string;
  issues: string[];
  arguments: { petitioner: string[]; respondent: string[] };
  holding: string;
  ratioDecidendi: string;
  citedPrecedents: string[];
  citations: unknown[];
  verificationStatus: string;
  provider: string;
  model: string;
  cached: boolean;
  updatedAt: string;
}

export interface PublicEntityDto {
  id: string;
  judgmentId: string;
  chunkId: string | null;
  entityType: string;
  name: string;
  normalizedName: string | null;
  contextSnippet: string | null;
  pageNumber: number | null;
  confidence: number | null;
  verified: boolean;
}

export interface PublicTimelineEventDto {
  id: string;
  judgmentId: string;
  chunkId: string | null;
  eventDate: string;
  sortOrder: number;
  title: string;
  description: string;
  sourceQuote: string | null;
  pageNumber: number | null;
  verified: boolean;
}

function serializeSummary(row: JudgmentSummary, cached: boolean): PublicSummaryDto {
  const args =
    typeof row.argumentsJson === "object" && row.argumentsJson !== null && !Array.isArray(row.argumentsJson)
      ? (row.argumentsJson as { petitioner?: unknown; respondent?: unknown })
      : {};
  return {
    id: row.id,
    judgmentId: row.judgmentId,
    facts: row.facts,
    issues: Array.isArray(row.issuesJson) ? (row.issuesJson as string[]) : [],
    arguments: {
      petitioner: Array.isArray(args.petitioner) ? (args.petitioner as string[]) : [],
      respondent: Array.isArray(args.respondent) ? (args.respondent as string[]) : [],
    },
    holding: row.holding,
    ratioDecidendi: row.ratioDecidendi,
    citedPrecedents: Array.isArray(row.citedPrecedentsJson) ? (row.citedPrecedentsJson as string[]) : [],
    citations: Array.isArray(row.citationsJson) ? row.citationsJson : [],
    verificationStatus: row.verificationStatus,
    provider: row.provider,
    model: row.model,
    cached,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeEntity(row: LegalEntity): PublicEntityDto {
  return {
    id: row.id,
    judgmentId: row.judgmentId,
    chunkId: row.chunkId,
    entityType: row.entityType,
    name: row.name,
    normalizedName: row.normalizedName,
    contextSnippet: row.contextSnippet,
    pageNumber: row.pageNumber,
    confidence: row.confidence,
    verified: row.verified,
  };
}

function serializeTimelineEvent(row: TimelineEvent): PublicTimelineEventDto {
  return {
    id: row.id,
    judgmentId: row.judgmentId,
    chunkId: row.chunkId,
    eventDate: row.eventDate,
    sortOrder: row.sortOrder,
    title: row.title,
    description: row.description,
    sourceQuote: row.sourceQuote,
    pageNumber: row.pageNumber,
    verified: row.verified,
  };
}

async function loadOwnedCompletedJudgment(prisma: AppPrismaClient, userId: string, judgmentId: string) {
  const judgment = await prisma.judgment.findFirst({
    where: { id: judgmentId, userId },
    select: {
      id: true,
      userId: true,
      status: true,
      caseTitle: true,
      originalFilename: true,
      courtName: true,
      neutralCitation: true,
      caseNumber: true,
      analysisExtractedAt: true,
    },
  });
  if (!judgment) {
    throw new AppError(404, "NOT_FOUND", "Judgment not found");
  }
  if (judgment.status !== "COMPLETED") {
    throw new AppError(
      409,
      "JUDGMENT_NOT_READY",
      "Judgment must finish ingestion before running AI analysis",
    );
  }
  return judgment;
}

async function loadJudgmentChunkContexts(
  prisma: AppPrismaClient,
  userId: string,
  judgment: {
    id: string;
    caseTitle: string | null;
    originalFilename: string;
    courtName: string | null;
    neutralCitation: string | null;
  },
  limit: number,
): Promise<AiQaChunkContextInput[]> {
  const chunks = await prisma.judgmentChunk.findMany({
    where: { judgmentId: judgment.id, userId },
    orderBy: { chunkIndex: "asc" },
    take: limit,
    select: {
      id: true,
      judgmentId: true,
      pageStart: true,
      pageEnd: true,
      paragraphStart: true,
      paragraphEnd: true,
      sectionLabel: true,
      content: true,
    },
  });
  if (chunks.length === 0) {
    throw new AppError(409, "JUDGMENT_NOT_READY", "Judgment has no extracted chunks available for analysis");
  }
  return chunks.map((chunk) => ({
    chunk_id: chunk.id,
    judgment_id: chunk.judgmentId,
    case_title: judgment.caseTitle ?? judgment.originalFilename,
    court_name: judgment.courtName,
    neutral_citation: judgment.neutralCitation,
    page_start: chunk.pageStart,
    page_end: chunk.pageEnd,
    paragraph_start: chunk.paragraphStart,
    paragraph_end: chunk.paragraphEnd,
    section_label: chunk.sectionLabel,
    content: chunk.content,
  }));
}

export function createAnalysisService({
  prisma,
  logger,
  aiClient,
}: {
  prisma: AppPrismaClient;
  logger: Logger;
  aiClient: JudgmentAiClient;
}) {
  return {
    async getJudgmentSummary({ userId, judgmentId }: { userId: string; judgmentId: string }) {
      const owned = await prisma.judgment.findFirst({
        where: { id: judgmentId, userId },
        select: { id: true },
      });
      if (!owned) {
        throw new AppError(404, "NOT_FOUND", "Judgment not found");
      }
      const existing = await prisma.judgmentSummary.findFirst({
        where: { judgmentId, userId },
      });
      return {
        summary: existing ? serializeSummary(existing, true) : null,
      };
    },

    async summarizeJudgment({
      userId,
      judgmentId,
      forceRefresh,
      requestId,
      ipAddress,
    }: {
      userId: string;
      judgmentId: string;
      forceRefresh: boolean;
      requestId: string;
      ipAddress: string | null;
    }) {
      const judgment = await loadOwnedCompletedJudgment(prisma, userId, judgmentId);

      if (!forceRefresh) {
        const cached = await prisma.judgmentSummary.findFirst({
          where: { judgmentId, userId },
        });
        if (cached) {
          return { summary: serializeSummary(cached, true) };
        }
      }

      const chunks = await loadJudgmentChunkContexts(prisma, userId, judgment, 30);

      let aiResult;
      try {
        aiResult = await aiClient.summarizeJudgment({
          judgmentId: judgment.id,
          title: judgment.caseTitle ?? judgment.originalFilename,
          chunks,
          requestId,
        });
      } catch (error) {
        await recordAuditSafe(prisma, logger, {
          actorUserId: userId,
          action: "JUDGMENT_SUMMARIZE_FAILED",
          resourceType: "judgment",
          resourceId: judgment.id,
          ipAddress,
          requestId,
          metadata: {
            errorCode: error instanceof AppError ? error.code : "AI_ANALYSIS_ERROR",
            errorMessage: sanitizeAiErrorMessage(
              error instanceof Error ? error.message : "Summarization failed",
            ),
          },
        });
        throw error;
      }

      const citationsJson = aiResult.citations.map((cit) => ({
        chunkId: cit.chunk_id,
        judgmentId: cit.judgment_id,
        quotedText: cit.quoted_text,
        claim: cit.claim,
        verified: cit.verified,
        verificationReason: cit.verification_reason,
        similarityScore: cit.similarity_score,
        pageStart: cit.page_start,
        pageEnd: cit.page_end,
        paragraphStart: cit.paragraph_start,
        paragraphEnd: cit.paragraph_end,
      }));

      const saved = await prisma.$transaction(async (tx) => {
        const upserted = await tx.judgmentSummary.upsert({
          where: { judgmentId: judgment.id },
          create: {
            judgmentId: judgment.id,
            userId,
            facts: aiResult.facts,
            issuesJson: aiResult.issues as Prisma.InputJsonValue,
            argumentsJson: aiResult.arguments as Prisma.InputJsonValue,
            holding: aiResult.holding,
            ratioDecidendi: aiResult.ratio_decidendi,
            citedPrecedentsJson: aiResult.cited_precedents as Prisma.InputJsonValue,
            citationsJson: citationsJson as Prisma.InputJsonValue,
            verificationStatus: aiResult.verification_status,
            provider: aiResult.provider,
            model: aiResult.model,
          },
          update: {
            facts: aiResult.facts,
            issuesJson: aiResult.issues as Prisma.InputJsonValue,
            argumentsJson: aiResult.arguments as Prisma.InputJsonValue,
            holding: aiResult.holding,
            ratioDecidendi: aiResult.ratio_decidendi,
            citedPrecedentsJson: aiResult.cited_precedents as Prisma.InputJsonValue,
            citationsJson: citationsJson as Prisma.InputJsonValue,
            verificationStatus: aiResult.verification_status,
            provider: aiResult.provider,
            model: aiResult.model,
          },
        });

        await recordAuditEntry(tx, {
          actorUserId: userId,
          action: "JUDGMENT_SUMMARIZED",
          resourceType: "judgment_summary",
          resourceId: upserted.id,
          ipAddress,
          requestId,
          metadata: {
            judgmentId: judgment.id,
            verificationStatus: aiResult.verification_status,
            provider: aiResult.provider,
            model: aiResult.model,
          },
        });

        return upserted;
      });

      return { summary: serializeSummary(saved, false) };
    },

    async compareJudgments({
      userId,
      input,
      requestId,
      ipAddress,
    }: {
      userId: string;
      input: CompareJudgmentsInput;
      requestId: string;
      ipAddress: string | null;
    }) {
      const uniqueIds = Array.from(new Set(input.judgmentIds));
      if (uniqueIds.length < 2 || uniqueIds.length > 5) {
        throw new AppError(
          400,
          "VALIDATION_ERROR",
          "Select between 2 and 5 distinct judgments to compare",
        );
      }

      const ownedJudgments = await prisma.judgment.findMany({
        where: { id: { in: uniqueIds }, userId },
        select: {
          id: true,
          status: true,
          caseTitle: true,
          originalFilename: true,
          courtName: true,
          caseNumber: true,
          neutralCitation: true,
          judgmentDate: true,
        },
      });
      if (ownedJudgments.length !== uniqueIds.length) {
        throw new AppError(404, "NOT_FOUND", "One or more selected judgments were not found");
      }

      const judgmentMap = new Map(ownedJudgments.map((j) => [j.id, j]));
      const orderedJudgments = uniqueIds.map((id) => judgmentMap.get(id)!);
      for (const item of orderedJudgments) {
        if (item.status !== "COMPLETED") {
          throw new AppError(
            409,
            "JUDGMENT_NOT_READY",
            `Judgment '${item.caseTitle ?? item.originalFilename}' must finish ingestion before comparison`,
          );
        }
      }

      const compareInputs = await Promise.all(
        orderedJudgments.map(async (item) => ({
          judgment_id: item.id,
          title: item.caseTitle ?? item.originalFilename,
          court_name: item.courtName,
          neutral_citation: item.neutralCitation,
          chunks: await loadJudgmentChunkContexts(prisma, userId, item, 8),
        })),
      );

      let aiResult;
      try {
        aiResult = await aiClient.compareJudgments({
          judgments: compareInputs,
          ...(input.focusQuestion ? { focusQuestion: input.focusQuestion } : {}),
          requestId,
        });
      } catch (error) {
        await recordAuditSafe(prisma, logger, {
          actorUserId: userId,
          action: "JUDGMENTS_COMPARE_FAILED",
          resourceType: "judgment_comparison",
          resourceId: uniqueIds[0] ?? null,
          ipAddress,
          requestId,
          metadata: {
            judgmentIds: uniqueIds,
            errorCode: error instanceof AppError ? error.code : "AI_ANALYSIS_ERROR",
            errorMessage: sanitizeAiErrorMessage(
              error instanceof Error ? error.message : "Comparison failed",
            ),
          },
        });
        throw error;
      }

      await recordAuditSafe(prisma, logger, {
        actorUserId: userId,
        action: "JUDGMENTS_COMPARED",
        resourceType: "judgment_comparison",
        resourceId: uniqueIds[0] ?? null,
        ipAddress,
        requestId,
        metadata: {
          judgmentIds: uniqueIds,
          verificationStatus: aiResult.verification_status,
          provider: aiResult.provider,
          model: aiResult.model,
        },
      });

      return {
        judgments: orderedJudgments.map((j) => ({
          id: j.id,
          caseTitle: j.caseTitle ?? j.originalFilename,
          courtName: j.courtName,
          caseNumber: j.caseNumber,
          neutralCitation: j.neutralCitation,
          judgmentDate: j.judgmentDate ? j.judgmentDate.toISOString().slice(0, 10) : null,
        })),
        sharedIssues: aiResult.shared_issues,
        divergences: aiResult.divergences.map((d) => ({
          topic: d.topic,
          analysis: d.analysis,
          judgmentIds: d.judgment_ids,
        })),
        precedentsCrossCited: aiResult.precedents_cross_cited,
        synthesis: aiResult.synthesis,
        citations: aiResult.citations.map((cit) => ({
          chunkId: cit.chunk_id,
          judgmentId: cit.judgment_id,
          quotedText: cit.quoted_text,
          claim: cit.claim,
          verified: cit.verified,
          verificationReason: cit.verification_reason,
          similarityScore: cit.similarity_score,
          pageStart: cit.page_start,
          pageEnd: cit.page_end,
          paragraphStart: cit.paragraph_start,
          paragraphEnd: cit.paragraph_end,
        })),
        verificationStatus: aiResult.verification_status,
        unverifiedClaimsDetected: aiResult.unverified_claims_detected,
        provider: aiResult.provider,
        model: aiResult.model,
      };
    },

    async getEntitiesAndTimeline({
      userId,
      judgmentId,
      refresh,
      requestId,
      ipAddress,
    }: {
      userId: string;
      judgmentId: string;
      refresh: boolean;
      requestId: string;
      ipAddress: string | null;
    }) {
      const judgment = await loadOwnedCompletedJudgment(prisma, userId, judgmentId);

      if (judgment.analysisExtractedAt !== null && !refresh) {
        const [entities, timeline] = await Promise.all([
          prisma.legalEntity.findMany({
            where: { judgmentId: judgment.id, userId },
            orderBy: [{ entityType: "asc" }, { name: "asc" }],
          }),
          prisma.timelineEvent.findMany({
            where: { judgmentId: judgment.id, userId },
            orderBy: [{ sortOrder: "asc" }, { eventDate: "asc" }],
          }),
        ]);
        return {
          judgmentId: judgment.id,
          extractedAt: judgment.analysisExtractedAt.toISOString(),
          cached: true,
          entities: entities.map(serializeEntity),
          timeline: timeline.map(serializeTimelineEvent),
        };
      }

      const chunks = await loadJudgmentChunkContexts(prisma, userId, judgment, 30);
      const validChunkIds = new Set(chunks.map((c) => c.chunk_id));

      let aiResult;
      try {
        aiResult = await aiClient.extractEntitiesAndTimeline({
          judgmentId: judgment.id,
          title: judgment.caseTitle ?? judgment.originalFilename,
          chunks,
          requestId,
        });
      } catch (error) {
        await recordAuditSafe(prisma, logger, {
          actorUserId: userId,
          action: "JUDGMENT_ANALYSIS_FAILED",
          resourceType: "judgment",
          resourceId: judgment.id,
          ipAddress,
          requestId,
          metadata: {
            errorCode: error instanceof AppError ? error.code : "AI_ANALYSIS_ERROR",
            errorMessage: sanitizeAiErrorMessage(
              error instanceof Error ? error.message : "Entity/timeline extraction failed",
            ),
          },
        });
        throw error;
      }

      const extractedAt = new Date();
      const persisted = await prisma.$transaction(async (tx) => {
        await tx.legalEntity.deleteMany({ where: { judgmentId: judgment.id, userId } });
        await tx.timelineEvent.deleteMany({ where: { judgmentId: judgment.id, userId } });

        const entityRows: LegalEntity[] = [];
        for (const item of aiResult.entities) {
          const created = await tx.legalEntity.create({
            data: {
              judgmentId: judgment.id,
              userId,
              chunkId: item.chunk_id && validChunkIds.has(item.chunk_id) ? item.chunk_id : null,
              entityType: item.entity_type,
              name: item.name,
              normalizedName: item.normalized_name,
              contextSnippet: item.context_snippet,
              pageNumber: item.page_number,
              confidence: item.confidence,
              verified: item.verified,
            },
          });
          entityRows.push(created);
        }

        const timelineRows: TimelineEvent[] = [];
        for (const item of aiResult.timeline) {
          const created = await tx.timelineEvent.create({
            data: {
              judgmentId: judgment.id,
              userId,
              chunkId: item.chunk_id && validChunkIds.has(item.chunk_id) ? item.chunk_id : null,
              eventDate: item.event_date,
              sortOrder: item.sort_order,
              title: item.title,
              description: item.description,
              sourceQuote: item.source_quote,
              pageNumber: item.page_number,
              verified: item.verified,
            },
          });
          timelineRows.push(created);
        }

        await tx.judgment.update({
          where: { id: judgment.id },
          data: { analysisExtractedAt: extractedAt },
        });

        await recordAuditEntry(tx, {
          actorUserId: userId,
          action: "JUDGMENT_ANALYSIS_EXTRACTED",
          resourceType: "judgment",
          resourceId: judgment.id,
          ipAddress,
          requestId,
          metadata: {
            entityCount: entityRows.length,
            timelineCount: timelineRows.length,
            provider: aiResult.provider,
            model: aiResult.model,
          },
        });

        return { entityRows, timelineRows };
      });

      return {
        judgmentId: judgment.id,
        extractedAt: extractedAt.toISOString(),
        cached: false,
        entities: persisted.entityRows.map(serializeEntity),
        timeline: persisted.timelineRows.map(serializeTimelineEvent),
      };
    },
  };
}
