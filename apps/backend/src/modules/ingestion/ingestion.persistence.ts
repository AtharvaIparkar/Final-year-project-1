import type { AppEnv } from "../../config/env.js";
import {
  Prisma,
  type EmbeddingIndexConfig,
  type IngestionStage,
  type Judgment,
  type JudgmentStatus,
} from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { recordAuditEntry } from "../audit/audit.service.js";
import {
  AiIngestionError,
  sanitizeAiErrorMessage,
  type AiEmbedBatchResult,
  type AiExtractResult,
  type AiLegalMetadataRecord,
} from "../judgments/judgment.ai-client.js";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VECTOR_UPDATE_BATCH_SIZE = 100;

type DbClient = Pick<
  AppPrismaClient,
  "embeddingIndexConfig" | "judgment" | "ingestionJob" | "judgmentChunk" | "auditLog" | "$queryRaw" | "$executeRaw"
>;

interface ConfidenceEntry {
  confidence?: unknown;
  source?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isManualOverride(
  confidenceMap: Record<string, unknown>,
  fieldKey: string,
): boolean {
  const entry = confidenceMap[fieldKey] as ConfidenceEntry | undefined;
  return isPlainObject(entry) && entry.source === "manual";
}

function parseUtcDateSafe(rawDate: string | null): Date | null {
  if (!rawDate || !ISO_DATE_RE.test(rawDate)) {
    return null;
  }
  const parsed = new Date(`${rawDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(rawDate)) {
    return null;
  }
  return parsed;
}

export function mergeJudgmentMetadata(
  existing: Pick<
    Judgment,
    | "caseTitle"
    | "courtName"
    | "caseNumber"
    | "judgmentDate"
    | "neutralCitation"
    | "judgesJson"
    | "partiesJson"
    | "statutesJson"
    | "metadataConfidenceJson"
  >,
  extracted: AiLegalMetadataRecord,
): Prisma.JudgmentUpdateInput {
  const mergedConfidence: Record<string, unknown> = isPlainObject(existing.metadataConfidenceJson)
    ? { ...existing.metadataConfidenceJson }
    : {};

  const stampExtractedConfidence = (fieldKey: string) => {
    const entry = extracted.metadata_confidence[fieldKey];
    if (entry) {
      mergedConfidence[fieldKey] = {
        confidence: entry.confidence,
        source: entry.source,
      };
    }
  };

  const updateData: Prisma.JudgmentUpdateInput = {};

  if (!isManualOverride(mergedConfidence, "case_title") && existing.caseTitle === null && extracted.case_title) {
    updateData.caseTitle = extracted.case_title;
    stampExtractedConfidence("case_title");
  }
  if (!isManualOverride(mergedConfidence, "court_name") && existing.courtName === null && extracted.court_name) {
    updateData.courtName = extracted.court_name;
    stampExtractedConfidence("court_name");
  }
  if (!isManualOverride(mergedConfidence, "case_number") && existing.caseNumber === null && extracted.case_number) {
    updateData.caseNumber = extracted.case_number;
    stampExtractedConfidence("case_number");
  }
  if (!isManualOverride(mergedConfidence, "neutral_citation") && existing.neutralCitation === null && extracted.neutral_citation) {
    updateData.neutralCitation = extracted.neutral_citation;
    stampExtractedConfidence("neutral_citation");
  }
  if (!isManualOverride(mergedConfidence, "judgment_date") && existing.judgmentDate === null) {
    const parsedDate = parseUtcDateSafe(extracted.judgment_date);
    if (parsedDate) {
      updateData.judgmentDate = parsedDate;
      stampExtractedConfidence("judgment_date");
    }
  }
  if (!isManualOverride(mergedConfidence, "judges") && existing.judgesJson === null && extracted.judges.length > 0) {
    updateData.judgesJson = extracted.judges as Prisma.InputJsonValue;
    stampExtractedConfidence("judges");
  }
  if (
    !isManualOverride(mergedConfidence, "parties") &&
    existing.partiesJson === null &&
    extracted.parties &&
    (extracted.parties.petitioner || extracted.parties.respondent)
  ) {
    updateData.partiesJson = extracted.parties as Prisma.InputJsonValue;
    stampExtractedConfidence("parties");
  }
  if (!isManualOverride(mergedConfidence, "statutes") && existing.statutesJson === null && extracted.statutes.length > 0) {
    updateData.statutesJson = extracted.statutes as Prisma.InputJsonValue;
    stampExtractedConfidence("statutes");
  }

  updateData.metadataConfidenceJson = mergedConfidence as Prisma.InputJsonValue;
  return updateData;
}

export async function validateActiveEmbeddingIndexConfig(
  db: Pick<DbClient, "embeddingIndexConfig">,
  expected: Pick<
    AppEnv,
    "EMBEDDING_PROVIDER" | "EMBEDDING_MODEL" | "EMBEDDING_MODEL_VERSION" | "EMBEDDING_DIM"
  >,
): Promise<EmbeddingIndexConfig> {
  const active = await db.embeddingIndexConfig.findFirst({
    where: { isActive: true },
  });

  if (!active) {
    throw new AiIngestionError(
      500,
      "EMBEDDING_CONFIG_MISMATCH",
      "No active EmbeddingIndexConfig exists in database",
      false,
    );
  }

  if (
    active.provider !== expected.EMBEDDING_PROVIDER ||
    active.modelName !== expected.EMBEDDING_MODEL ||
    active.modelVersion !== expected.EMBEDDING_MODEL_VERSION ||
    active.dimensions !== expected.EMBEDDING_DIM
  ) {
    const code =
      active.dimensions !== expected.EMBEDDING_DIM
        ? "EMBEDDING_DIMENSION_MISMATCH"
        : "EMBEDDING_MODEL_MISMATCH";
    throw new AiIngestionError(
      422,
      code,
      `Active index config (${active.provider}/${active.modelName}@${active.modelVersion}, dim=${active.dimensions}) mismatches configured runtime (${expected.EMBEDDING_PROVIDER}/${expected.EMBEDDING_MODEL}@${expected.EMBEDDING_MODEL_VERSION}, dim=${expected.EMBEDDING_DIM})`,
      false,
    );
  }

  return active;
}

export function formatValidatedVectorLiteral(vector: number[], expectedDimensions: number): string {
  if (vector.length !== expectedDimensions) {
    throw new AiIngestionError(
      422,
      "EMBEDDING_DIMENSION_MISMATCH",
      `Expected ${expectedDimensions}-dim vector, received ${vector.length}`,
      false,
      { expected_dim: expectedDimensions, received_dim: vector.length },
    );
  }
  for (let i = 0; i < vector.length; i += 1) {
    const val = vector[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new AiIngestionError(
        502,
        "INVALID_PROVIDER_RESPONSE",
        `Embedding vector contains non-finite value at index ${i}`,
        false,
      );
    }
  }
  return `[${vector.join(",")}]`;
}

export async function checkJudgmentRunnableState(
  prisma: AppPrismaClient,
  judgmentId: string,
): Promise<{ exists: boolean; status: JudgmentStatus | null; originalFilename: string | null }> {
  const row = await prisma.judgment.findUnique({
    where: { id: judgmentId },
    select: { status: true, originalFilename: true },
  });
  return {
    exists: row !== null,
    status: row?.status ?? null,
    originalFilename: row?.originalFilename ?? null,
  };
}

export async function updateIngestionStageProgress(params: {
  prisma: AppPrismaClient;
  judgmentId: string;
  ingestionJobId: string;
  judgmentStatus: JudgmentStatus;
  stage: IngestionStage;
  progressPercent: number;
  attemptCount?: number;
  markStarted?: boolean;
}): Promise<{ exists: boolean; alreadyCompleted: boolean }> {
  const {
    prisma,
    judgmentId,
    ingestionJobId,
    judgmentStatus,
    stage,
    progressPercent,
    attemptCount,
    markStarted,
  } = params;

  return prisma.$transaction(async (tx) => {
    const current = await tx.judgment.findUnique({
      where: { id: judgmentId },
      select: { id: true, status: true },
    });
    if (!current) {
      return { exists: false, alreadyCompleted: false };
    }
    if (current.status === "COMPLETED") {
      return { exists: true, alreadyCompleted: true };
    }

    await tx.judgment.update({
      where: { id: judgmentId },
      data: { status: judgmentStatus },
    });

    await tx.ingestionJob.updateMany({
      where: { id: ingestionJobId, judgmentId },
      data: {
        status: judgmentStatus,
        stage,
        progressPercent,
        ...(attemptCount !== undefined ? { attemptCount } : {}),
        ...(markStarted ? { startedAt: new Date() } : {}),
      },
    });

    return { exists: true, alreadyCompleted: false };
  });
}

export async function persistIngestionResult(params: {
  prisma: AppPrismaClient;
  judgmentId: string;
  ingestionJobId: string;
  requestId: string;
  extractResult: AiExtractResult;
  embedResult: AiEmbedBatchResult;
}): Promise<{
  persisted: boolean;
  deletedMidFlight: boolean;
  alreadyCompleted: boolean;
  chunkCount: number;
}> {
  const {
    prisma,
    judgmentId,
    ingestionJobId,
    requestId,
    extractResult,
    embedResult,
  } = params;

  if (extractResult.chunks.length === 0) {
    throw new AiIngestionError(
      422,
      "NO_EXTRACTABLE_TEXT",
      "Document yielded no extractable chunks",
      false,
    );
  }
  if (embedResult.vectors.length !== extractResult.chunks.length) {
    throw new AiIngestionError(
      502,
      "INVALID_PROVIDER_RESPONSE",
      `Vector count (${embedResult.vectors.length}) does not match chunk count (${extractResult.chunks.length})`,
      false,
    );
  }

  return prisma.$transaction(
    async (tx) => {
      // Acquire row lock first so concurrent DELETE commits cleanly before this transaction decides existence.
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM judgments
        WHERE id = ${judgmentId}::uuid
        FOR UPDATE
      `;
      if (locked.length === 0) {
        return {
          persisted: false,
          deletedMidFlight: true,
          alreadyCompleted: false,
          chunkCount: 0,
        };
      }

      const existingJudgment = await tx.judgment.findUnique({
        where: { id: judgmentId },
      });
      if (!existingJudgment) {
        return {
          persisted: false,
          deletedMidFlight: true,
          alreadyCompleted: false,
          chunkCount: 0,
        };
      }
      if (existingJudgment.status === "COMPLETED") {
        return {
          persisted: false,
          deletedMidFlight: false,
          alreadyCompleted: true,
          chunkCount: 0,
        };
      }

      const activeConfig = await validateActiveEmbeddingIndexConfig(tx, {
        EMBEDDING_PROVIDER: embedResult.provider as "gemini",
        EMBEDDING_MODEL: embedResult.model,
        EMBEDDING_MODEL_VERSION: embedResult.modelVersion,
        EMBEDDING_DIM: embedResult.dimensions,
      });

      const vectorLiterals = embedResult.vectors.map((vector) =>
        formatValidatedVectorLiteral(vector, activeConfig.dimensions),
      );

      await tx.judgmentChunk.deleteMany({
        where: { judgmentId },
      });

      const createdChunks = await tx.judgmentChunk.createManyAndReturn({
        data: extractResult.chunks.map((chunk) => ({
          judgmentId,
          userId: existingJudgment.userId,
          chunkIndex: chunk.chunk_index,
          content: chunk.content,
          sectionLabel: chunk.section_label,
          paragraphStart: chunk.paragraph_start,
          paragraphEnd: chunk.paragraph_end,
          pageStart: chunk.page_start,
          pageEnd: chunk.page_end,
          charStart: chunk.char_start,
          charEnd: chunk.char_end,
          metadataJson: {
            estimatedTokens: chunk.estimated_tokens,
          },
          embeddingProvider: activeConfig.provider,
          embeddingModel: activeConfig.modelName,
          embeddingModelVersion: activeConfig.modelVersion,
          embeddingDimensions: activeConfig.dimensions,
        })),
        select: {
          id: true,
          chunkIndex: true,
        },
      });

      const vectorByChunkIndex = new Map<number, string>();
      extractResult.chunks.forEach((chunk, idx) => {
        const literal = vectorLiterals[idx];
        if (literal !== undefined) {
          vectorByChunkIndex.set(chunk.chunk_index, literal);
        }
      });

      const orderedIds: string[] = [];
      const orderedVectors: string[] = [];
      for (const row of createdChunks) {
        const vec = vectorByChunkIndex.get(row.chunkIndex);
        if (!vec) {
          throw new AiIngestionError(
            502,
            "INVALID_PROVIDER_RESPONSE",
            `Missing embedding vector for chunkIndex ${row.chunkIndex}`,
            false,
          );
        }
        orderedIds.push(row.id);
        orderedVectors.push(vec);
      }

      for (let i = 0; i < orderedIds.length; i += VECTOR_UPDATE_BATCH_SIZE) {
        const idBatch = orderedIds.slice(i, i + VECTOR_UPDATE_BATCH_SIZE);
        const vecBatch = orderedVectors.slice(i, i + VECTOR_UPDATE_BATCH_SIZE);
        await tx.$executeRaw`
          UPDATE judgment_chunks AS jc
          SET embedding = v.vec_text::vector
          FROM UNNEST(${idBatch}::uuid[], ${vecBatch}::text[]) AS v(id, vec_text)
          WHERE jc.id = v.id
        `;
      }

      const extractionSummaryJson: Prisma.InputJsonValue = {
        pageCount: extractResult.page_count,
        nativePageCount: extractResult.native_page_count,
        ocrPageCount: extractResult.ocr_page_count,
        skippedPageCount: extractResult.skipped_page_count,
        pages: extractResult.pages.map((p) => ({
          pageNumber: p.page_number,
          method: p.method,
          ocrProvider: p.ocr_provider,
          charCount: p.char_count,
          lineCount: p.line_count,
          wordCount: p.word_count,
          confidence: p.confidence,
        })),
      };

      const mergedMetadata = mergeJudgmentMetadata(existingJudgment, extractResult.metadata);

      await tx.judgment.update({
        where: { id: judgmentId },
        data: {
          ...mergedMetadata,
          pageCount: extractResult.page_count,
          extractionSummaryJson,
          embeddingProvider: activeConfig.provider,
          embeddingModel: activeConfig.modelName,
          embeddingModelVersion: activeConfig.modelVersion,
          embeddingDimensions: activeConfig.dimensions,
          status: "COMPLETED",
          errorCode: null,
          errorMessage: null,
        },
      });

      await tx.ingestionJob.updateMany({
        where: { id: ingestionJobId, judgmentId },
        data: {
          status: "COMPLETED",
          stage: "COMPLETED",
          progressPercent: 100,
          completedAt: new Date(),
          errorCode: null,
          errorMessage: null,
        },
      });

      await recordAuditEntry(tx, {
        actorUserId: existingJudgment.userId,
        action: "JUDGMENT_INGESTION_COMPLETED",
        resourceType: "judgment",
        resourceId: judgmentId,
        requestId,
        metadata: {
          ingestionJobId,
          chunkCount: extractResult.chunks.length,
          pageCount: extractResult.page_count,
          ocrPageCount: extractResult.ocr_page_count,
          embeddingModel: activeConfig.modelName,
          embeddingDimensions: activeConfig.dimensions,
        },
      });

      return {
        persisted: true,
        deletedMidFlight: false,
        alreadyCompleted: false,
        chunkCount: extractResult.chunks.length,
      };
    },
    { timeout: 60_000 },
  );
}

export async function markJudgmentIngestionFailed(params: {
  prisma: AppPrismaClient;
  judgmentId: string;
  ingestionJobId: string;
  requestId: string;
  errorCode: string;
  errorMessage: string;
  attemptCount?: number;
}): Promise<boolean> {
  const {
    prisma,
    judgmentId,
    ingestionJobId,
    requestId,
    errorCode,
    errorMessage,
    attemptCount,
  } = params;
  const safeMessage = sanitizeAiErrorMessage(errorMessage);

  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string; user_id: string; status: string }>>`
      SELECT id, user_id, status::text
      FROM judgments
      WHERE id = ${judgmentId}::uuid
      FOR UPDATE
    `;
    const row = locked[0];
    if (!row || row.status === "COMPLETED") {
      return false;
    }

    await tx.judgment.update({
      where: { id: judgmentId },
      data: {
        status: "FAILED",
        errorCode,
        errorMessage: safeMessage,
      },
    });

    await tx.ingestionJob.updateMany({
      where: { id: ingestionJobId, judgmentId },
      data: {
        status: "FAILED",
        stage: "FAILED",
        errorCode,
        errorMessage: safeMessage,
        completedAt: new Date(),
        ...(attemptCount !== undefined ? { attemptCount } : {}),
      },
    });

    await recordAuditEntry(tx, {
      actorUserId: row.user_id,
      action: "JUDGMENT_INGESTION_FAILED",
      resourceType: "judgment",
      resourceId: judgmentId,
      requestId,
      metadata: {
        ingestionJobId,
        errorCode,
        errorMessage: safeMessage,
      },
    });

    return true;
  });
}

export async function recordTransientJobAttemptError(params: {
  prisma: AppPrismaClient;
  judgmentId: string;
  ingestionJobId: string;
  errorCode: string;
  errorMessage: string;
  attemptCount: number;
}): Promise<void> {
  const { prisma, judgmentId, ingestionJobId, errorCode, errorMessage, attemptCount } = params;
  await prisma.ingestionJob
    .updateMany({
      where: { id: ingestionJobId, judgmentId },
      data: {
        errorCode,
        errorMessage: sanitizeAiErrorMessage(errorMessage),
        attemptCount,
      },
    })
    .catch(() => undefined);
}
