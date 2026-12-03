import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createLogger } from "../src/lib/logger.js";
import { createPrismaClient } from "../src/lib/prisma.js";
import { createRedisClient } from "../src/lib/redis.js";
import { createS3Client } from "../src/lib/s3.js";
import { createIngestionQueues, type IngestionQueues } from "../src/modules/ingestion/ingestion.queue.js";
import { getTestEnv } from "./test-helpers.js";

function normalizedVector(dim: number, hotIndex: number): number[] {
  return Array.from({ length: dim }, (_, i) => (i === hotIndex ? 1 : 0));
}

describe("Phase 3 Plan 3.3 Workspaces, Hybrid RRF Search, Grounded RAG Q&A & Chat History Integration", () => {
  const baseEnv = getTestEnv();
  const prisma = createPrismaClient(baseEnv.DATABASE_URL);
  const redis = createRedisClient(baseEnv.REDIS_URL);
  const s3 = createS3Client(baseEnv);
  const logger = createLogger("silent");
  const testRunId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const rateLimitPrefix = `lra:test-p3-rl:${testRunId}:`;
  const bullPrefix = `lra_test_p3_bull_${testRunId}`;

  const createdUserIds: string[] = [];
  const createdConfigIds: string[] = [];

  let aiStubServer: http.Server;
  let aiStubBaseUrl = "";
  let qaBehavior: "verified" | "hallucinated" | "quota_402" = "verified";
  let embedQueryHotIndex = 0;

  let queues: IngestionQueues;
  let userAToken = "";
  let userAId = "";
  let userBToken = "";
  let userBId = "";

  let judgmentA1Id = "";
  let judgmentA2Id = "";
  let chunkA1Id = "";
  let chunkA2Id = "";

  function makeApp(envOverrides?: Partial<typeof baseEnv>) {
    return createApp({
      env: {
        ...baseEnv,
        AI_SERVICE_URL: aiStubBaseUrl,
        ...envOverrides,
      },
      logger,
      prisma,
      redis,
      s3,
      ingestionQueues: queues,
      rateLimitMax: 500,
      rateLimitPrefix: `${rateLimitPrefix}global:`,
      searchRateLimitMax: 200,
      searchRateLimitPrefix: `${rateLimitPrefix}search:`,
      researchRateLimitMax: 200,
      researchRateLimitPrefix: `${rateLimitPrefix}research:`,
    });
  }

  beforeAll(async () => {
    const existingConfig = await prisma.embeddingIndexConfig.findFirst({
      where: { isActive: true },
    });
    if (!existingConfig) {
      const cfg = await prisma.embeddingIndexConfig.create({
        data: {
          provider: "gemini",
          modelName: "gemini-embedding-001",
          modelVersion: "001",
          dimensions: 768,
          isActive: true,
        },
        select: { id: true },
      });
      createdConfigIds.push(cfg.id);
    }

    aiStubServer = http.createServer((req, res) => {
      const bodyChunks: Buffer[] = [];
      req.on("data", (c) => bodyChunks.push(c as Buffer));
      req.on("end", () => {
        const rawBody = Buffer.concat(bodyChunks).toString("utf8");
        const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

        if (req.url === "/internal/v1/embed-query") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              provider: "gemini",
              model: "gemini-embedding-001",
              model_version: "001",
              dimensions: 768,
              task_type: "RETRIEVAL_QUERY",
              normalized_by: "adapter_l2",
              vector: normalizedVector(768, embedQueryHotIndex),
            }),
          );
          return;
        }

        if (req.url === "/internal/v1/qa") {
          if (qaBehavior === "quota_402") {
            res.writeHead(402, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  code: "PROVIDER_QUOTA_EXCEEDED",
                  message: "Gemini Q&A quota exhausted cleanly without paid fallback",
                },
              }),
            );
            return;
          }

          if (qaBehavior === "hallucinated") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                answer: "Fabricated claim [chunk:nonexistent-chunk-id].",
                citations: [
                  {
                    chunk_id: "nonexistent-chunk-id",
                    judgment_id: null,
                    quoted_text: "Completely fabricated quote text.",
                    claim: "Hallucinated claim",
                    verified: false,
                    verification_reason: "UNKNOWN_CHUNK_ID",
                    similarity_score: 0,
                    page_start: null,
                    page_end: null,
                    paragraph_start: null,
                    paragraph_end: null,
                  },
                ],
                verification_status: "UNVERIFIED",
                unverified_claims_detected: true,
                provider: "gemini",
                model: "gemini-2.0-flash",
                usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
              }),
            );
            return;
          }

          const passedChunks = (parsed["chunks"] as Array<Record<string, unknown>>) ?? [];
          const first = passedChunks[0]!;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              answer: `Under Section 302 IPC, intention must be established [chunk:${String(first["chunk_id"])}].`,
              citations: [
                {
                  chunk_id: String(first["chunk_id"]),
                  judgment_id: String(first["judgment_id"]),
                  quoted_text: "Section 302 IPC requires proof of intention beyond reasonable doubt.",
                  claim: "Section 302 intention rule",
                  verified: true,
                  verification_reason: "EXACT_SUBSTRING",
                  similarity_score: 1.0,
                  page_start: Number(first["page_start"]),
                  page_end: Number(first["page_end"]),
                  paragraph_start: first["paragraph_start"] as number | null,
                  paragraph_end: first["paragraph_end"] as number | null,
                },
              ],
              verification_status: "VERIFIED",
              unverified_claims_detected: false,
              provider: "gemini",
              model: "gemini-2.0-flash",
              usage: { prompt_tokens: 110, completion_tokens: 35, total_tokens: 145 },
            }),
          );
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found" } }));
      });
    });

    await new Promise<void>((resolve) => {
      aiStubServer.listen(0, "127.0.0.1", () => {
        const addr = aiStubServer.address() as AddressInfo;
        aiStubBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    queues = createIngestionQueues(baseEnv.REDIS_URL, logger, bullPrefix);
    const app = makeApp();

    const regA = await request(app).post("/api/v1/auth/register").send({
      email: `p3-user-a-${testRunId}@example.com`,
      password: "StrongPassword!123",
      fullName: "Phase 3 User A",
    });
    expect(regA.status).toBe(201);
    userAToken = regA.body.accessToken as string;
    userAId = regA.body.user.id as string;
    createdUserIds.push(userAId);

    const regB = await request(app).post("/api/v1/auth/register").send({
      email: `p3-user-b-${testRunId}@example.com`,
      password: "StrongPassword!123",
      fullName: "Phase 3 User B",
    });
    expect(regB.status).toBe(201);
    userBToken = regB.body.accessToken as string;
    userBId = regB.body.user.id as string;
    createdUserIds.push(userBId);

    // Seed two COMPLETED indexed judgments for User A with real vector(768) embeddings
    const j1 = await prisma.judgment.create({
      data: {
        userId: userAId,
        visibility: "PRIVATE",
        status: "COMPLETED",
        originalFilename: "murder_appeal.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 1024,
        sha256Checksum: crypto.randomBytes(32).toString("hex"),
        objectKey: `users/${userAId}/judgments/${crypto.randomUUID()}.pdf`,
        caseTitle: "State v. Suresh Murder Appeal",
        courtName: "Supreme Court of India",
        caseNumber: "Criminal Appeal No. 777 of 2024",
        neutralCitation: "2024 INSC 777",
        judgmentDate: new Date("2024-04-10T00:00:00.000Z"),
        judgesJson: ["Justice R. Verma"],
        statutesJson: ["Section 302 IPC"],
        embeddingProvider: "gemini",
        embeddingModel: "gemini-embedding-001",
        embeddingModelVersion: "001",
        embeddingDimensions: 768,
      },
    });
    judgmentA1Id = j1.id;

    const j2 = await prisma.judgment.create({
      data: {
        userId: userAId,
        visibility: "PRIVATE",
        status: "COMPLETED",
        originalFilename: "bail_petition.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 1024,
        sha256Checksum: crypto.randomBytes(32).toString("hex"),
        objectKey: `users/${userAId}/judgments/${crypto.randomUUID()}.pdf`,
        caseTitle: "Karan v. State Bail Matter",
        courtName: "High Court of Delhi",
        caseNumber: "Bail Appln No. 88 of 2023",
        neutralCitation: "2023:DHC:888",
        judgmentDate: new Date("2023-09-12T00:00:00.000Z"),
        judgesJson: ["Justice S. Mehta"],
        statutesJson: ["Section 438 CrPC"],
        embeddingProvider: "gemini",
        embeddingModel: "gemini-embedding-001",
        embeddingModelVersion: "001",
        embeddingDimensions: 768,
      },
    });
    judgmentA2Id = j2.id;

    const c1 = await prisma.judgmentChunk.create({
      data: {
        judgmentId: j1.id,
        userId: userAId,
        chunkIndex: 0,
        content: "Section 302 IPC requires proof of intention beyond reasonable doubt.",
        sectionLabel: "ANALYSIS",
        paragraphStart: 4,
        paragraphEnd: 5,
        pageStart: 2,
        pageEnd: 2,
        charStart: 0,
        charEnd: 68,
        embeddingProvider: "gemini",
        embeddingModel: "gemini-embedding-001",
        embeddingModelVersion: "001",
        embeddingDimensions: 768,
      },
    });
    chunkA1Id = c1.id;

    const c2 = await prisma.judgmentChunk.create({
      data: {
        judgmentId: j2.id,
        userId: userAId,
        chunkIndex: 0,
        content: "Anticipatory bail under Section 438 CrPC protects personal liberty.",
        sectionLabel: "HELD",
        paragraphStart: 2,
        paragraphEnd: 2,
        pageStart: 1,
        pageEnd: 1,
        charStart: 0,
        charEnd: 67,
        embeddingProvider: "gemini",
        embeddingModel: "gemini-embedding-001",
        embeddingModelVersion: "001",
        embeddingDimensions: 768,
      },
    });
    chunkA2Id = c2.id;

    const vec0 = `[${normalizedVector(768, 0).join(",")}]`;
    const vec1 = `[${normalizedVector(768, 1).join(",")}]`;
    await prisma.$executeRaw`UPDATE judgment_chunks SET embedding = ${vec0}::vector WHERE id = ${chunkA1Id}::uuid`;
    await prisma.$executeRaw`UPDATE judgment_chunks SET embedding = ${vec1}::vector WHERE id = ${chunkA2Id}::uuid`;
  });

  beforeEach(() => {
    qaBehavior = "verified";
    embedQueryHotIndex = 0;
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { actorUserId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (createdConfigIds.length > 0) {
      await prisma.embeddingIndexConfig.deleteMany({ where: { id: { in: createdConfigIds } } });
    }
    await queues.close();
    const rlKeys = await redis.keys(`${rateLimitPrefix}*`);
    if (rlKeys.length > 0) {
      await redis.del(...rlKeys);
    }
    await new Promise<void>((resolve) => aiStubServer.close(() => resolve()));
    await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  });

  it("manages private workspaces with strict cross-user isolation and supports hybrid RRF + filtered search", async () => {
    const app = makeApp();

    // 1. Create workspace and attach judgmentA1
    const wsRes = await request(app)
      .post("/api/v1/workspaces")
      .set("Authorization", `Bearer ${userAToken}`)
      .send({ name: "Supreme Court Appeals", description: "IPC 302 matters" });
    expect(wsRes.status).toBe(201);
    const workspaceId = wsRes.body.workspace.id as string;

    const attachRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/judgments`)
      .set("Authorization", `Bearer ${userAToken}`)
      .send({ judgmentId: judgmentA1Id });
    expect(attachRes.status).toBe(200);

    // Cross-user isolation: User B gets 404 on User A's workspace and cannot attach User A's judgment
    expect(
      (await request(app).get(`/api/v1/workspaces/${workspaceId}`).set("Authorization", `Bearer ${userBToken}`)).status,
    ).toBe(404);
    const wsB = await request(app)
      .post("/api/v1/workspaces")
      .set("Authorization", `Bearer ${userBToken}`)
      .send({ name: "User B Workspace" });
    expect(
      (
        await request(app)
          .post(`/api/v1/workspaces/${String(wsB.body.workspace.id)}/judgments`)
          .set("Authorization", `Bearer ${userBToken}`)
          .send({ judgmentId: judgmentA1Id })
      ).status,
    ).toBe(404);

    // 2. Hybrid RRF search returns matching passage with vectorRank, ftsRank, and rrfScore
    const hybridRes = await request(app)
      .post("/api/v1/search/hybrid")
      .set("Authorization", `Bearer ${userAToken}`)
      .send({ query: "Section 302 IPC", mode: "hybrid", limit: 10 });
    expect(hybridRes.status).toBe(200);
    expect(hybridRes.body.items[0].chunkId).toBe(chunkA1Id);
    expect(hybridRes.body.items[0].rrfScore).toBeGreaterThan(0);

    // 3. Neutral citation + metadata filter narrows strictly to High Court Delhi 2023 bail judgment
    embedQueryHotIndex = 1;
    const filteredRes = await request(app)
      .post("/api/v1/search/hybrid")
      .set("Authorization", `Bearer ${userAToken}`)
      .send({
        query: "2023:DHC:888",
        mode: "hybrid",
        courtName: "Delhi",
        year: 2023,
      });
    expect(filteredRes.status).toBe(200);
    expect(filteredRes.body.items).toHaveLength(1);
    expect(filteredRes.body.items[0].chunkId).toBe(chunkA2Id);

    // 4. Workspace filter restricts search even for semantic match
    embedQueryHotIndex = 1;
    const wsSearchRes = await request(app)
      .post("/api/v1/search/hybrid")
      .set("Authorization", `Bearer ${userAToken}`)
      .send({ query: "bail", mode: "hybrid", workspaceId });
    expect(wsSearchRes.status).toBe(200);
    expect(wsSearchRes.body.items.every((item: { judgmentId: string }) => item.judgmentId === judgmentA1Id)).toBe(
      true,
    );

    // 5. Cross-user isolation in hybrid search: User B sees 0 results
    const userBSearch = await request(app)
      .post("/api/v1/search/hybrid")
      .set("Authorization", `Bearer ${userBToken}`)
      .send({ query: "Section 302 IPC", mode: "hybrid" });
    expect(userBSearch.status).toBe(200);
    expect(userBSearch.body.items).toHaveLength(0);

    // 6. Embedding index model mismatch blocks query safely (422 EMBEDDING_MODEL_MISMATCH)
    const mismatchedApp = makeApp({ EMBEDDING_MODEL: "mismatched-embedding-model" });
    const mismatchRes = await request(mismatchedApp)
      .post("/api/v1/search/hybrid")
      .set("Authorization", `Bearer ${userAToken}`)
      .send({ query: "Section 302 IPC", mode: "hybrid" });
    expect(mismatchRes.status).toBe(422);
    expect(mismatchRes.body.error.code).toBe("EMBEDDING_MODEL_MISMATCH");
  });

  it("executes grounded RAG Q&A, persists citations and chat history, handles unverified/402 errors, and isolates chunks/chats", async () => {
    const app = makeApp();

    // 1. Verified Q&A persists ChatSession + USER/ASSISTANT ChatMessage + MessageCitation
    const askRes = await request(app)
      .post("/api/v1/research/ask")
      .set("Authorization", `Bearer ${userAToken}`)
      .send({ question: "When does Section 302 IPC apply?", judgmentIds: [judgmentA1Id] });
    expect(askRes.status).toBe(200);
    expect(askRes.body.verificationStatus).toBe("VERIFIED");
    expect(askRes.body.citations).toHaveLength(1);
    expect(askRes.body.citations[0].verified).toBe(true);
    expect(askRes.body.citations[0].chunkId).toBe(chunkA1Id);

    const sessionId = askRes.body.sessionId as string;

    // 2. Follow-up turn in same session persists cleanly & User B gets 404
    const followUp = await request(app)
      .post("/api/v1/research/ask")
      .set("Authorization", `Bearer ${userAToken}`)
      .send({ question: "Elaborate on intention proof", chatSessionId: sessionId, judgmentIds: [judgmentA1Id] });
    expect(followUp.status).toBe(200);
    expect(followUp.body.sessionId).toBe(sessionId);

    const detailRes = await request(app)
      .get(`/api/v1/chats/${sessionId}`)
      .set("Authorization", `Bearer ${userAToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.messages).toHaveLength(4);
    expect(detailRes.body.citedPassages[0].chunkId).toBe(chunkA1Id);

    expect(
      (await request(app).get(`/api/v1/chats/${sessionId}`).set("Authorization", `Bearer ${userBToken}`)).status,
    ).toBe(404);

    // 3. Chunks read endpoint scoped to owner
    const chunksRes = await request(app)
      .get(`/api/v1/judgments/${judgmentA1Id}/chunks`)
      .set("Authorization", `Bearer ${userAToken}`);
    expect(chunksRes.status).toBe(200);
    expect(chunksRes.body.items[0].id).toBe(chunkA1Id);
    expect(
      (await request(app).get(`/api/v1/judgments/${judgmentA1Id}/chunks`).set("Authorization", `Bearer ${userBToken}`)).status,
    ).toBe(404);

    // 4. Unverified / fabricated chunk ID persists cleanly as UNVERIFIED (no FK crash!)
    qaBehavior = "hallucinated";
    const hallucinatedRes = await request(app)
      .post("/api/v1/research/ask")
      .set("Authorization", `Bearer ${userAToken}`)
      .send({ question: "Any fabricated holding?", judgmentIds: [judgmentA1Id] });
    expect(hallucinatedRes.status).toBe(200);
    expect(hallucinatedRes.body.verificationStatus).toBe("UNVERIFIED");
    expect(hallucinatedRes.body.unverifiedClaimsDetected).toBe(true);
    expect(hallucinatedRes.body.citations[0].verified).toBe(false);
    expect(hallucinatedRes.body.citations[0].chunkId).toBeNull();
    expect(hallucinatedRes.body.citations[0].citedChunkRef).toBe("nonexistent-chunk-id");

    // 5. Provider HTTP 402 surfaces explicitly without silent fallback and logs RESEARCH_QA_FAILED
    qaBehavior = "quota_402";
    const quotaRes = await request(app)
      .post("/api/v1/research/ask")
      .set("Authorization", `Bearer ${userAToken}`)
      .send({ question: "Trigger quota fail", judgmentIds: [judgmentA1Id] });
    expect(quotaRes.status).toBe(402);
    expect(quotaRes.body.error.code).toBe("PROVIDER_QUOTA_EXCEEDED");

    const failedAudit = await prisma.auditLog.findFirst({
      where: { actorUserId: userAId, action: "RESEARCH_QA_FAILED" },
    });
    expect(failedAudit).not.toBeNull();
  });
});
