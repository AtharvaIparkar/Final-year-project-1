import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import { Prisma } from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { AppError } from "../../middleware/error-handler.js";
import { recordAuditSafe } from "../audit/audit.service.js";
import {
  formatValidatedVectorLiteral,
  validateActiveEmbeddingIndexConfig,
} from "../ingestion/ingestion.persistence.js";
import type { JudgmentAiClient } from "../judgments/judgment.ai-client.js";
import type { HybridSearchInput } from "./search.schemas.js";

export const RRF_K = 60;

export interface SearchPassageHit {
  chunkId: string;
  judgmentId: string;
  chunkIndex: number;
  content: string;
  sectionLabel: string | null;
  pageStart: number;
  pageEnd: number;
  paragraphStart: number | null;
  paragraphEnd: number | null;
  caseTitle: string | null;
  courtName: string | null;
  caseNumber: string | null;
  neutralCitation: string | null;
  judgmentDate: string | null;
  vectorRank: number | null;
  ftsRank: number | null;
  cosineSimilarity: number | null;
  lexicalScore: number | null;
  rrfScore: number;
}

export interface SearchServiceDeps {
  prisma: AppPrismaClient;
  env: AppEnv;
  logger: Logger;
  aiClient: JudgmentAiClient;
}

export function createSearchService({
  prisma,
  env,
  logger,
  aiClient,
}: SearchServiceDeps) {
  async function resolveScopedJudgmentIds(
    userId: string,
    workspaceId?: string,
    judgmentIds?: string[],
  ): Promise<string[] | null> {
    let scoped: string[] | null = judgmentIds ? Array.from(new Set(judgmentIds)) : null;

    if (workspaceId) {
      const workspace = await prisma.workspace.findFirst({
        where: { id: workspaceId, userId },
        select: {
          id: true,
          workspaceJudgments: { select: { judgmentId: true } },
        },
      });
      if (!workspace) {
        throw new AppError(404, "NOT_FOUND", "Workspace not found");
      }
      const wsIds = workspace.workspaceJudgments.map((wj) => wj.judgmentId);
      scoped = scoped ? scoped.filter((id) => wsIds.includes(id)) : wsIds;
    }

    return scoped;
  }

  return {
    async searchPassages({
      userId,
      input,
      requestId,
      ipAddress,
    }: {
      userId: string;
      input: HybridSearchInput;
      requestId: string;
      ipAddress: string | null;
    }) {
      const scopedJudgmentIds = await resolveScopedJudgmentIds(
        userId,
        input.workspaceId,
        input.judgmentIds,
      );

      if (scopedJudgmentIds !== null && scopedJudgmentIds.length === 0) {
        return {
          items: [] as SearchPassageHit[],
          total: 0,
          mode: input.mode,
          rrfK: RRF_K,
          embeddingModel: env.EMBEDDING_MODEL,
          embeddingDimensions: env.EMBEDDING_DIM,
        };
      }

      const activeConfig = await validateActiveEmbeddingIndexConfig(prisma, env);

      let vectorLiteral: string | null = null;
      if (input.mode === "hybrid" || input.mode === "semantic") {
        const queryEmbedding = await aiClient.embedQuery({
          query: input.query,
          requestId,
        });

        if (
          queryEmbedding.provider !== activeConfig.provider ||
          queryEmbedding.model !== activeConfig.modelName ||
          queryEmbedding.modelVersion !== activeConfig.modelVersion ||
          queryEmbedding.dimensions !== activeConfig.dimensions
        ) {
          throw new AppError(
            422,
            "EMBEDDING_MODEL_MISMATCH",
            "Query embedding configuration does not match active pgvector index",
          );
        }

        vectorLiteral = formatValidatedVectorLiteral(
          queryEmbedding.vector,
          activeConfig.dimensions,
        );
      }

      const conditions: Prisma.Sql[] = [
        Prisma.sql`jc.user_id = ${userId}::uuid`,
        Prisma.sql`j.user_id = ${userId}::uuid`,
        Prisma.sql`j.status = 'COMPLETED'::"JudgmentStatus"`,
      ];

      if (scopedJudgmentIds !== null) {
        conditions.push(Prisma.sql`j.id = ANY(${scopedJudgmentIds}::uuid[])`);
      }
      if (input.courtName) {
        conditions.push(Prisma.sql`j.court_name ILIKE ${`%${input.courtName}%`}`);
      }
      if (input.year !== undefined) {
        conditions.push(Prisma.sql`EXTRACT(YEAR FROM j.judgment_date)::int = ${input.year}`);
      }
      if (input.judge) {
        conditions.push(Prisma.sql`j.judges_json::text ILIKE ${`%${input.judge}%`}`);
      }
      if (input.statute) {
        conditions.push(
          Prisma.sql`(j.statutes_json::text ILIKE ${`%${input.statute}%`} OR jc.content ILIKE ${`%${input.statute}%`})`,
        );
      }

      const baseWhere = Prisma.join(conditions, " AND ");
      const likePattern = `%${input.query}%`;
      const candidatePool = Math.max(40, input.limit * 4);

      const vectorCte =
        vectorLiteral !== null && (input.mode === "hybrid" || input.mode === "semantic")
          ? Prisma.sql`
            vector_candidates AS (
              SELECT
                jc.id AS chunk_id,
                ROW_NUMBER() OVER (ORDER BY jc.embedding <=> ${vectorLiteral}::vector ASC, jc.chunk_index ASC) AS vec_rank,
                (1.0 - (jc.embedding <=> ${vectorLiteral}::vector))::float8 AS cosine_similarity
              FROM judgment_chunks jc
              JOIN judgments j ON j.id = jc.judgment_id
              WHERE ${baseWhere}
                AND jc.embedding IS NOT NULL
                AND jc.embedding_model = ${activeConfig.modelName}
                AND jc.embedding_model_version = ${activeConfig.modelVersion}
                AND jc.embedding_dimensions = ${activeConfig.dimensions}
              ORDER BY jc.embedding <=> ${vectorLiteral}::vector ASC, jc.chunk_index ASC
              LIMIT ${candidatePool}
            )`
          : Prisma.sql`
            vector_candidates AS (
              SELECT NULL::uuid AS chunk_id, NULL::bigint AS vec_rank, NULL::float8 AS cosine_similarity
              WHERE false
            )`;

      const ftsCte =
        input.mode === "hybrid" || input.mode === "keyword"
          ? Prisma.sql`
            fts_candidates AS (
              SELECT
                jc.id AS chunk_id,
                ROW_NUMBER() OVER (
                  ORDER BY
                    (
                      ts_rank_cd(jc.search_vector, websearch_to_tsquery('english', ${input.query})) +
                      CASE
                        WHEN j.neutral_citation ILIKE ${likePattern} OR j.case_number ILIKE ${likePattern} THEN 0.5
                        WHEN j.case_title ILIKE ${likePattern} THEN 0.25
                        ELSE 0.0
                      END
                    ) DESC,
                    jc.chunk_index ASC
                ) AS fts_rank,
                (
                  ts_rank_cd(jc.search_vector, websearch_to_tsquery('english', ${input.query})) +
                  CASE
                    WHEN j.neutral_citation ILIKE ${likePattern} OR j.case_number ILIKE ${likePattern} THEN 0.5
                    WHEN j.case_title ILIKE ${likePattern} THEN 0.25
                    ELSE 0.0
                  END
                )::float8 AS lexical_score
              FROM judgment_chunks jc
              JOIN judgments j ON j.id = jc.judgment_id
              WHERE ${baseWhere}
                AND (
                  jc.search_vector @@ websearch_to_tsquery('english', ${input.query})
                  OR j.neutral_citation ILIKE ${likePattern}
                  OR j.case_number ILIKE ${likePattern}
                  OR j.case_title ILIKE ${likePattern}
                )
              ORDER BY lexical_score DESC, jc.chunk_index ASC
              LIMIT ${candidatePool}
            )`
          : Prisma.sql`
            fts_candidates AS (
              SELECT NULL::uuid AS chunk_id, NULL::bigint AS fts_rank, NULL::float8 AS lexical_score
              WHERE false
            )`;

      const rows = await prisma.$queryRaw<SearchPassageHit[]>(Prisma.sql`
        WITH
        ${vectorCte},
        ${ftsCte},
        merged AS (
          SELECT
            COALESCE(v.chunk_id, f.chunk_id) AS id,
            v.vec_rank,
            f.fts_rank,
            v.cosine_similarity,
            f.lexical_score,
            (
              COALESCE(1.0 / (${RRF_K}::float8 + v.vec_rank), 0.0) +
              COALESCE(1.0 / (${RRF_K}::float8 + f.fts_rank), 0.0)
            )::float8 AS rrf_score
          FROM vector_candidates v
          FULL OUTER JOIN fts_candidates f ON f.chunk_id = v.chunk_id
        )
        SELECT
          jc.id AS "chunkId",
          jc.judgment_id AS "judgmentId",
          jc.chunk_index AS "chunkIndex",
          jc.content AS "content",
          jc.section_label AS "sectionLabel",
          jc.page_start AS "pageStart",
          jc.page_end AS "pageEnd",
          jc.paragraph_start AS "paragraphStart",
          jc.paragraph_end AS "paragraphEnd",
          COALESCE(j.case_title, j.original_filename) AS "caseTitle",
          j.court_name AS "courtName",
          j.case_number AS "caseNumber",
          j.neutral_citation AS "neutralCitation",
          TO_CHAR(j.judgment_date, 'YYYY-MM-DD') AS "judgmentDate",
          merged.vec_rank::int AS "vectorRank",
          merged.fts_rank::int AS "ftsRank",
          merged.cosine_similarity AS "cosineSimilarity",
          merged.lexical_score AS "lexicalScore",
          merged.rrf_score AS "rrfScore"
        FROM merged
        JOIN judgment_chunks jc ON jc.id = merged.id
        JOIN judgments j ON j.id = jc.judgment_id
        WHERE jc.user_id = ${userId}::uuid
          AND j.user_id = ${userId}::uuid
        ORDER BY merged.rrf_score DESC, COALESCE(merged.vec_rank, 999999) ASC, COALESCE(merged.fts_rank, 999999) ASC
        LIMIT ${input.limit}
      `);

      await recordAuditSafe(prisma, logger, {
        actorUserId: userId,
        action: "HYBRID_SEARCH_EXECUTED",
        resourceType: "search",
        ipAddress,
        requestId,
        metadata: {
          mode: input.mode,
          resultCount: rows.length,
          workspaceId: input.workspaceId ?? null,
        },
      });

      return {
        items: rows,
        total: rows.length,
        mode: input.mode,
        rrfK: RRF_K,
        embeddingModel: activeConfig.modelName,
        embeddingDimensions: activeConfig.dimensions,
      };
    },
  };
}
