import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createPrismaClient } from "../src/lib/prisma.js";
import { getTestEnv } from "./test-helpers.js";

function buildNormalizedVectorLiteral(dimensions: number, hotIndex: number): string {
  const values = Array.from({ length: dimensions }, (_, index) => (index === hotIndex ? 1 : 0));
  return `[${values.join(",")}]`;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

describe("Phase 2 judgment schema integration (PostgreSQL + pgvector)", () => {
  const env = getTestEnv();
  const prisma = createPrismaClient(env.DATABASE_URL);
  const createdUserIds: string[] = [];
  const createdOutboxEventIds: string[] = [];
  const createdConfigIds: string[] = [];

  afterAll(async () => {
    if (createdOutboxEventIds.length > 0) {
      await prisma.outboxEvent.deleteMany({
        where: { id: { in: createdOutboxEventIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    if (createdConfigIds.length > 0) {
      await prisma.embeddingIndexConfig.deleteMany({
        where: { id: { in: createdConfigIds } },
      });
    }
    await prisma.$disconnect();
  });

  it("verifies Phase 2 tables, vector(768), generated tsvector, HNSW, and GIN indexes", async () => {
    const columns = await prisma.$queryRaw<
      Array<{ attname: string; data_type: string; attgenerated: string }>
    >`
      SELECT attname, format_type(atttypid, atttypmod) AS data_type, attgenerated::text AS attgenerated
      FROM pg_attribute
      WHERE attrelid = 'judgment_chunks'::regclass
        AND attname IN ('embedding', 'search_vector')
        AND NOT attisdropped
      ORDER BY attname ASC
    `;

    expect(columns).toEqual([
      { attname: "embedding", data_type: "vector(768)", attgenerated: "" },
      { attname: "search_vector", data_type: "tsvector", attgenerated: "s" },
    ]);

    const indexes = await prisma.$queryRaw<Array<{ indexname: string; indexdef: string }>>`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'judgment_chunks_embedding_hnsw_idx',
          'judgment_chunks_search_vector_gin_idx',
          'embedding_index_configs_single_active_idx'
        )
      ORDER BY indexname ASC
    `;

    expect(indexes).toHaveLength(3);
    const byName = new Map(indexes.map((row) => [row.indexname, row.indexdef]));
    expect(byName.get("judgment_chunks_embedding_hnsw_idx")).toContain("USING hnsw");
    expect(byName.get("judgment_chunks_embedding_hnsw_idx")).toContain("vector_cosine_ops");
    expect(byName.get("judgment_chunks_search_vector_gin_idx")).toContain("USING gin");
    expect(byName.get("embedding_index_configs_single_active_idx")).toContain(
      "WHERE (is_active = true)",
    );
  });

  it("enforces single-active EmbeddingIndexConfig via partial unique index", async () => {
    const existingActive = await prisma.embeddingIndexConfig.findFirst({
      where: { isActive: true },
      select: { id: true },
    });

    if (!existingActive) {
      const seedConfig = await prisma.embeddingIndexConfig.create({
        data: {
          provider: "gemini",
          modelName: "gemini-embedding-001",
          modelVersion: "001",
          dimensions: 768,
          isActive: true,
        },
        select: { id: true },
      });
      createdConfigIds.push(seedConfig.id);
    }

    let duplicateError: unknown = null;
    try {
      await prisma.embeddingIndexConfig.create({
        data: {
          provider: "gemini",
          modelName: "gemini-embedding-001",
          modelVersion: "002",
          dimensions: 768,
          isActive: true,
        },
      });
    } catch (error) {
      duplicateError = error;
    }

    expect(duplicateError).not.toBeNull();
    expect(getErrorCode(duplicateError)).toBe("P2002");

    const inactiveConfig = await prisma.embeddingIndexConfig.create({
      data: {
        provider: "gemini",
        modelName: "gemini-embedding-001",
        modelVersion: "test-inactive",
        dimensions: 768,
        isActive: false,
      },
      select: { id: true },
    });
    createdConfigIds.push(inactiveConfig.id);
    expect(inactiveConfig.id).toBeTruthy();
  });

  it("supports vector(768) cosine search, rejects vector(769), populates generated tsvector, scopes dedup by userId, and keeps OutboxEvent on Judgment delete", async () => {
    const userA = await prisma.user.create({
      data: {
        email: `phase2-user-a-${randomUUID()}@example.com`,
        fullName: "Phase 2 Test User A",
        passwordHash: "not-used-in-schema-test",
        role: "USER",
      },
      select: { id: true },
    });
    const userB = await prisma.user.create({
      data: {
        email: `phase2-user-b-${randomUUID()}@example.com`,
        fullName: "Phase 2 Test User B",
        passwordHash: "not-used-in-schema-test",
        role: "USER",
      },
      select: { id: true },
    });
    createdUserIds.push(userA.id, userB.id);

    const sharedChecksum = "a".repeat(64);
    const judgmentA = await prisma.judgment.create({
      data: {
        userId: userA.id,
        visibility: "PRIVATE",
        status: "COMPLETED",
        originalFilename: "synthetic-ipc-302.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 2048,
        sha256Checksum: sharedChecksum,
        objectKey: `users/${userA.id}/judgments/${randomUUID()}/synthetic-ipc-302.pdf`,
        embeddingProvider: "gemini",
        embeddingModel: "gemini-embedding-001",
        embeddingModelVersion: "001",
        embeddingDimensions: 768,
      },
      select: { id: true, objectKey: true },
    });

    // Same userId + same SHA-256 checksum must fail with P2002
    let sameUserDupError: unknown = null;
    try {
      await prisma.judgment.create({
        data: {
          userId: userA.id,
          visibility: "PRIVATE",
          status: "UPLOADING",
          originalFilename: "duplicate-upload.pdf",
          mimeType: "application/pdf",
          fileSizeBytes: 2048,
          sha256Checksum: sharedChecksum,
          objectKey: `users/${userA.id}/judgments/${randomUUID()}/duplicate-upload.pdf`,
        },
      });
    } catch (error) {
      sameUserDupError = error;
    }
    expect(sameUserDupError).not.toBeNull();
    expect(getErrorCode(sameUserDupError)).toBe("P2002");

    // Different userId + identical SHA-256 checksum must succeed independently
    const judgmentB = await prisma.judgment.create({
      data: {
        userId: userB.id,
        visibility: "PRIVATE",
        status: "UPLOADING",
        originalFilename: "user-b-same-pdf.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 2048,
        sha256Checksum: sharedChecksum,
        objectKey: `users/${userB.id}/judgments/${randomUUID()}/user-b-same-pdf.pdf`,
      },
      select: { id: true },
    });
    expect(judgmentB.id).not.toBe(judgmentA.id);

    const chunk0 = await prisma.judgmentChunk.create({
      data: {
        judgmentId: judgmentA.id,
        userId: userA.id,
        chunkIndex: 0,
        sectionLabel: "Murder Charge",
        content: "The accused was convicted under Section 302 IPC for intentional homicide.",
        pageStart: 1,
        pageEnd: 1,
        charStart: 0,
        charEnd: 74,
        embeddingProvider: "gemini",
        embeddingModel: "gemini-embedding-001",
        embeddingModelVersion: "001",
        embeddingDimensions: 768,
      },
      select: { id: true },
    });

    const chunk1 = await prisma.judgmentChunk.create({
      data: {
        judgmentId: judgmentA.id,
        userId: userA.id,
        chunkIndex: 1,
        sectionLabel: "Bail Application",
        content: "Anticipatory bail under Section 438 CrPC was considered.",
        pageStart: 2,
        pageEnd: 2,
        charStart: 75,
        charEnd: 131,
        embeddingProvider: "gemini",
        embeddingModel: "gemini-embedding-001",
        embeddingModelVersion: "001",
        embeddingDimensions: 768,
      },
      select: { id: true },
    });

    const vec768First = buildNormalizedVectorLiteral(768, 0);
    const vec768Second = buildNormalizedVectorLiteral(768, 1);

    await prisma.$executeRaw`
      UPDATE judgment_chunks
      SET embedding = ${vec768First}::vector
      WHERE id = ${chunk0.id}::uuid
    `;
    await prisma.$executeRaw`
      UPDATE judgment_chunks
      SET embedding = ${vec768Second}::vector
      WHERE id = ${chunk1.id}::uuid
    `;

    const nearest = await prisma.$queryRaw<Array<{ id: string; distance: number }>>`
      SELECT id, (embedding <=> ${vec768First}::vector)::float8 AS distance
      FROM judgment_chunks
      WHERE judgment_id = ${judgmentA.id}::uuid
      ORDER BY embedding <=> ${vec768First}::vector ASC
      LIMIT 1
    `;
    expect(nearest).toHaveLength(1);
    expect(nearest[0]?.id).toBe(chunk0.id);
    expect(nearest[0]?.distance).toBeCloseTo(0, 6);

    // Wrong vector dimension (769) must be rejected by PostgreSQL
    const vec769 = buildNormalizedVectorLiteral(769, 0);
    await expect(
      prisma.$executeRaw`
        UPDATE judgment_chunks
        SET embedding = ${vec769}::vector
        WHERE id = ${chunk0.id}::uuid
      `,
    ).rejects.toThrow(/768|769|dimensions/i);

    // Generated tsvector auto-populates from both section_label and content
    const ftsBodyMatches = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM judgment_chunks
      WHERE judgment_id = ${judgmentA.id}::uuid
        AND search_vector @@ websearch_to_tsquery('english', 'Section 302 IPC')
    `;
    expect(ftsBodyMatches.map((row) => row.id)).toEqual([chunk0.id]);

    const ftsSectionMatches = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM judgment_chunks
      WHERE judgment_id = ${judgmentA.id}::uuid
        AND search_vector @@ websearch_to_tsquery('english', 'Murder Charge')
    `;
    expect(ftsSectionMatches.map((row) => row.id)).toEqual([chunk0.id]);

    // Transactional IngestionJob + OutboxEvent; deleting Judgment cascades Job/Chunks but keeps OutboxEvent
    const outboxEvent = await prisma.$transaction(async (tx) => {
      await tx.ingestionJob.create({
        data: {
          judgmentId: judgmentA.id,
          userId: userA.id,
          stage: "COMPLETED",
          status: "COMPLETED",
          progressPercent: 100,
        },
      });
      return tx.outboxEvent.create({
        data: {
          eventType: "DELETE_S3_OBJECT",
          status: "PENDING",
          judgmentId: judgmentA.id,
          userId: userA.id,
          objectKey: judgmentA.objectKey,
          payloadJson: { objectKey: judgmentA.objectKey },
        },
        select: { id: true },
      });
    });
    createdOutboxEventIds.push(outboxEvent.id);

    await prisma.judgment.delete({ where: { id: judgmentA.id } });

    const remainingJobs = await prisma.ingestionJob.count({
      where: { judgmentId: judgmentA.id },
    });
    const remainingChunks = await prisma.judgmentChunk.count({
      where: { judgmentId: judgmentA.id },
    });
    const survivingOutbox = await prisma.outboxEvent.findUnique({
      where: { id: outboxEvent.id },
      select: { id: true, eventType: true, judgmentId: true, objectKey: true },
    });

    expect(remainingJobs).toBe(0);
    expect(remainingChunks).toBe(0);
    expect(survivingOutbox).toEqual({
      id: outboxEvent.id,
      eventType: "DELETE_S3_OBJECT",
      judgmentId: judgmentA.id,
      objectKey: judgmentA.objectKey,
    });
  });
});
