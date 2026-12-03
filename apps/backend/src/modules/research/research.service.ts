import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type {
  ChatMessage,
  ChatSession,
  MessageCitation,
  Prisma,
} from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { AppError } from "../../middleware/error-handler.js";
import { recordAuditEntry, recordAuditSafe } from "../audit/audit.service.js";
import {
  sanitizeAiErrorMessage,
  type AiQaConversationTurnInput,
  type JudgmentAiClient,
} from "../judgments/judgment.ai-client.js";
import { createSearchService, type SearchPassageHit } from "../search/search.service.js";
import type { AskResearchInput } from "./research.schemas.js";

export interface PublicCitationDto {
  id: string;
  chunkId: string | null;
  judgmentId: string | null;
  citedChunkRef: string;
  quotedText: string;
  claim: string | null;
  verified: boolean;
  verificationReason: string | null;
  similarityScore: number | null;
  pageStart: number | null;
  pageEnd: number | null;
  paragraphStart: number | null;
  paragraphEnd: number | null;
}

export interface PublicChatMessageDto {
  id: string;
  sessionId: string;
  role: string;
  content: string;
  provider: string | null;
  model: string | null;
  verificationStatus: string | null;
  usage: unknown;
  retrievedChunkIds: unknown;
  citations: PublicCitationDto[];
  createdAt: string;
}

export interface PublicChatSessionDto {
  id: string;
  workspaceId: string | null;
  title: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

function serializeCitation(row: MessageCitation): PublicCitationDto {
  return {
    id: row.id,
    chunkId: row.chunkId,
    judgmentId: row.judgmentId,
    citedChunkRef: row.citedChunkRef,
    quotedText: row.quotedText,
    claim: row.claim,
    verified: row.verified,
    verificationReason: row.verificationReason,
    similarityScore: row.similarityScore,
    pageStart: row.pageStart,
    pageEnd: row.pageEnd,
    paragraphStart: row.paragraphStart,
    paragraphEnd: row.paragraphEnd,
  };
}

function serializeMessage(
  row: ChatMessage & { citations?: MessageCitation[] },
): PublicChatMessageDto {
  return {
    id: row.id,
    sessionId: row.sessionId,
    role: row.role,
    content: row.content,
    provider: row.provider,
    model: row.model,
    verificationStatus: row.verificationStatus,
    usage: row.usageJson,
    retrievedChunkIds: row.retrievedChunkIdsJson,
    citations: (row.citations ?? []).map(serializeCitation),
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeSession(
  row: ChatSession & { _count?: { messages: number } },
): PublicChatSessionDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    messageCount: row._count?.messages ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function buildSessionTitle(question: string): string {
  const cleaned = question.replace(/\s+/g, " ").trim();
  if (cleaned.length <= 72) {
    return cleaned;
  }
  return `${cleaned.slice(0, 69)}...`;
}

export function createResearchService({
  prisma,
  env,
  logger,
  aiClient,
}: {
  prisma: AppPrismaClient;
  env: AppEnv;
  logger: Logger;
  aiClient: JudgmentAiClient;
}) {
  const searchService = createSearchService({ prisma, env, logger, aiClient });

  return {
    async askQuestion({
      userId,
      input,
      requestId,
      ipAddress,
    }: {
      userId: string;
      input: AskResearchInput;
      requestId: string;
      ipAddress: string | null;
    }) {
      let existingSession: { id: string; workspaceId: string | null } | null = null;
      let conversationHistory: AiQaConversationTurnInput[] = [];

      if (input.chatSessionId) {
        existingSession = await prisma.chatSession.findFirst({
          where: { id: input.chatSessionId, userId },
          select: { id: true, workspaceId: true },
        });
        if (!existingSession) {
          throw new AppError(404, "NOT_FOUND", "Chat session not found");
        }

        const recentMessages = await prisma.chatMessage.findMany({
          where: { sessionId: existingSession.id, userId },
          orderBy: { createdAt: "desc" },
          take: 6,
          select: { role: true, content: true },
        });
        conversationHistory = recentMessages
          .reverse()
          .filter((m) => m.role === "USER" || m.role === "ASSISTANT")
          .map((m) => ({
            role: m.role === "USER" ? "user" : "assistant",
            content: m.content,
          }));
      }

      const effectiveWorkspaceId = input.workspaceId ?? existingSession?.workspaceId ?? undefined;

      const searchResult = await searchService.searchPassages({
        userId,
        input: {
          query: input.question,
          mode: input.mode,
          limit: input.topK,
          ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}),
          ...(input.judgmentIds ? { judgmentIds: input.judgmentIds } : {}),
          ...(input.courtName ? { courtName: input.courtName } : {}),
          ...(input.year !== undefined ? { year: input.year } : {}),
          ...(input.judge ? { judge: input.judge } : {}),
          ...(input.statute ? { statute: input.statute } : {}),
        },
        requestId,
        ipAddress,
      });

      const retrievedChunks: SearchPassageHit[] = searchResult.items;
      const chunkById = new Map(retrievedChunks.map((chunk) => [chunk.chunkId, chunk]));

      let answerText: string;
      let verificationStatus: "VERIFIED" | "PARTIAL" | "UNVERIFIED" | "NO_CITATIONS";
      let unverifiedClaimsDetected = false;
      let provider: string | null = null;
      let model: string | null = null;
      let usagePayload: Record<string, number | null> | null = null;
      let citationsInput: Array<{
        chunkId: string | null;
        judgmentId: string | null;
        citedChunkRef: string;
        quotedText: string;
        claim: string | null;
        verified: boolean;
        verificationReason: string;
        similarityScore: number | null;
        pageStart: number | null;
        pageEnd: number | null;
        paragraphStart: number | null;
        paragraphEnd: number | null;
      }> = [];

      if (retrievedChunks.length === 0) {
        answerText =
          "Insufficient evidence: no indexed judgment passages matched your query or selected scope. Upload and wait for judgment indexing to finish, or broaden your filters.";
        verificationStatus = "NO_CITATIONS";
      } else {
        try {
          const qaResult = await aiClient.askLegalQuestion({
            question: input.question,
            chunks: retrievedChunks.map((hit) => ({
              chunk_id: hit.chunkId,
              judgment_id: hit.judgmentId,
              case_title: hit.caseTitle,
              court_name: hit.courtName,
              neutral_citation: hit.neutralCitation,
              page_start: hit.pageStart,
              page_end: hit.pageEnd,
              paragraph_start: hit.paragraphStart,
              paragraph_end: hit.paragraphEnd,
              section_label: hit.sectionLabel,
              content: hit.content,
            })),
            conversationHistory,
            requestId,
          });

          answerText = qaResult.answer;
          verificationStatus = qaResult.verification_status;
          unverifiedClaimsDetected = qaResult.unverified_claims_detected;
          provider = qaResult.provider;
          model = qaResult.model;
          usagePayload = {
            promptTokens: qaResult.usage.prompt_tokens,
            completionTokens: qaResult.usage.completion_tokens,
            totalTokens: qaResult.usage.total_tokens,
          };
          citationsInput = qaResult.citations.map((cit) => {
            const matched = chunkById.get(cit.chunk_id);
            return {
              chunkId: matched ? matched.chunkId : null,
              judgmentId: matched ? matched.judgmentId : null,
              citedChunkRef: cit.chunk_id,
              quotedText: cit.quoted_text,
              claim: cit.claim ?? null,
              verified: Boolean(matched && cit.verified),
              verificationReason: matched ? cit.verification_reason : "UNKNOWN_CHUNK_ID",
              similarityScore: cit.similarity_score ?? null,
              pageStart: matched ? matched.pageStart : null,
              pageEnd: matched ? matched.pageEnd : null,
              paragraphStart: matched ? matched.paragraphStart : null,
              paragraphEnd: matched ? matched.paragraphEnd : null,
            };
          });
        } catch (error) {
          const code = error instanceof AppError ? error.code : "AI_QA_ERROR";
          const safeMsg = sanitizeAiErrorMessage(
            error instanceof Error ? error.message : "Legal Q&A request failed",
          );
          await recordAuditSafe(prisma, logger, {
            actorUserId: userId,
            action: "RESEARCH_QA_FAILED",
            resourceType: "research",
            resourceId: existingSession?.id ?? effectiveWorkspaceId ?? null,
            ipAddress,
            requestId,
            metadata: { errorCode: code, errorMessage: safeMsg },
          });
          throw error;
        }
      }

      const persisted = await prisma.$transaction(async (tx) => {
        const session = existingSession
          ? await tx.chatSession.update({
              where: { id: existingSession.id },
              data: { updatedAt: new Date() },
            })
          : await tx.chatSession.create({
              data: {
                userId,
                workspaceId: effectiveWorkspaceId ?? null,
                title: buildSessionTitle(input.question),
              },
            });

        await tx.chatMessage.create({
          data: {
            sessionId: session.id,
            userId,
            role: "USER",
            content: input.question,
          },
        });

        const assistantMsg = await tx.chatMessage.create({
          data: {
            sessionId: session.id,
            userId,
            role: "ASSISTANT",
            content: answerText,
            provider,
            model,
            verificationStatus,
            ...(usagePayload !== null
              ? { usageJson: usagePayload as Prisma.InputJsonValue }
              : {}),
            retrievedChunkIdsJson: retrievedChunks.map((c) => c.chunkId) as Prisma.InputJsonValue,
            ...(citationsInput.length > 0
              ? {
                  citations: {
                    create: citationsInput,
                  },
                }
              : {}),
          },
          include: {
            citations: true,
          },
        });

        await recordAuditEntry(tx, {
          actorUserId: userId,
          action: "RESEARCH_QA_EXECUTED",
          resourceType: "chat_session",
          resourceId: session.id,
          ipAddress,
          requestId,
          metadata: {
            messageId: assistantMsg.id,
            retrievedCount: retrievedChunks.length,
            verificationStatus,
            provider,
            model,
          },
        });

        return { session, assistantMsg };
      });

      return {
        sessionId: persisted.session.id,
        messageId: persisted.assistantMsg.id,
        answer: persisted.assistantMsg.content,
        citations: persisted.assistantMsg.citations.map(serializeCitation),
        verificationStatus,
        unverifiedClaimsDetected,
        provider,
        model,
        usage: usagePayload,
        retrievedChunks,
      };
    },

    async listChatSessions(userId: string) {
      const sessions = await prisma.chatSession.findMany({
        where: { userId },
        orderBy: { updatedAt: "desc" },
        include: {
          _count: {
            select: { messages: true },
          },
        },
      });
      return {
        items: sessions.map(serializeSession),
        total: sessions.length,
      };
    },

    async getChatSessionDetail({ userId, sessionId }: { userId: string; sessionId: string }) {
      const session = await prisma.chatSession.findFirst({
        where: { id: sessionId, userId },
        include: {
          _count: { select: { messages: true } },
          messages: {
            orderBy: { createdAt: "asc" },
            include: { citations: true },
          },
        },
      });
      if (!session) {
        throw new AppError(404, "NOT_FOUND", "Chat session not found");
      }

      const chunkIds = Array.from(
        new Set(
          session.messages.flatMap((msg) =>
            msg.citations
              .map((cit) => cit.chunkId)
              .filter((id): id is string => typeof id === "string"),
          ),
        ),
      );

      const citedPassages =
        chunkIds.length > 0
          ? await prisma.judgmentChunk.findMany({
              where: { id: { in: chunkIds }, userId },
              select: {
                id: true,
                judgmentId: true,
                chunkIndex: true,
                content: true,
                sectionLabel: true,
                pageStart: true,
                pageEnd: true,
                paragraphStart: true,
                paragraphEnd: true,
                judgment: {
                  select: {
                    caseTitle: true,
                    originalFilename: true,
                    courtName: true,
                    caseNumber: true,
                    neutralCitation: true,
                  },
                },
              },
            })
          : [];

      return {
        session: serializeSession(session),
        messages: session.messages.map(serializeMessage),
        citedPassages: citedPassages.map((p) => ({
          chunkId: p.id,
          judgmentId: p.judgmentId,
          chunkIndex: p.chunkIndex,
          content: p.content,
          sectionLabel: p.sectionLabel,
          pageStart: p.pageStart,
          pageEnd: p.pageEnd,
          paragraphStart: p.paragraphStart,
          paragraphEnd: p.paragraphEnd,
          caseTitle: p.judgment.caseTitle ?? p.judgment.originalFilename,
          courtName: p.judgment.courtName,
          caseNumber: p.judgment.caseNumber,
          neutralCitation: p.judgment.neutralCitation,
        })),
      };
    },

    async deleteChatSession({ userId, sessionId }: { userId: string; sessionId: string }) {
      const existing = await prisma.chatSession.findFirst({
        where: { id: sessionId, userId },
        select: { id: true },
      });
      if (!existing) {
        throw new AppError(404, "NOT_FOUND", "Chat session not found");
      }
      await prisma.chatSession.delete({ where: { id: existing.id } });
      return { deleted: true, sessionId: existing.id };
    },
  };
}
