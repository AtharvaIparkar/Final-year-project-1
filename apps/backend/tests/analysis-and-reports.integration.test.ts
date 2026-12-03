import { randomUUID } from "node:crypto";
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { createLogger } from "../src/lib/logger.js";
import { createPrismaClient } from "../src/lib/prisma.js";
import { createRedisClient } from "../src/lib/redis.js";
import { createS3Client } from "../src/lib/s3.js";
import { renderMarkdownToPdfBuffer } from "../src/modules/reports/pdf-writer.js";
import { getTestEnv } from "./test-helpers.js";

describe("Phase 4 Analysis, Comparison, Entities, Timeline, Dashboard & Reports Integration", () => {
  const baseEnv = getTestEnv();
  const prisma = createPrismaClient(baseEnv.DATABASE_URL);
  const redis = createRedisClient(baseEnv.REDIS_URL);
  const s3 = createS3Client(baseEnv);
  const logger = createLogger("silent");
  const rateLimitPrefix = `lra:test-p4-rl:${Date.now()}-${randomUUID().slice(0, 8)}:`;

  let aiStubServer: http.Server;
  let aiStubUrl = "";
  let failSummarize = false;

  const createdUserIds: string[] = [];

  beforeAll(async () => {
    aiStubServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        const bodyRaw = Buffer.concat(chunks).toString("utf8");
        const body = bodyRaw ? (JSON.parse(bodyRaw) as Record<string, unknown>) : {};
        const url = req.url ?? "";

        if (url === "/internal/v1/summarize") {
          if (failSummarize) {
            res.writeHead(402, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  code: "PROVIDER_QUOTA_EXCEEDED",
                  message: "Gemini free-tier quota exceeded",
                },
              }),
            );
            return;
          }
          const reqChunks = body["chunks"] as Array<{ chunk_id: string; judgment_id: string }>;
          const first = reqChunks[0]!;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              judgment_id: body["judgment_id"],
              facts: "Appeal against conviction under Section 302 IPC.",
              issues: ["Whether prosecution proved homicidal intent beyond reasonable doubt."],
              arguments: {
                petitioner: ["Recovery witness turned hostile."],
                respondent: ["Eyewitness testimony was corroborated by medical report."],
              },
              holding: "Appeal dismissed; conviction upheld.",
              ratio_decidendi: "Consistent ocular testimony supported by medical evidence sustains conviction.",
              cited_precedents: ["Virsa Singh v. State of Punjab"],
              citations: [
                {
                  chunk_id: first.chunk_id,
                  judgment_id: first.judgment_id,
                  quoted_text: "Section 302 IPC intention was proved beyond reasonable doubt",
                  claim: "Proof of mens rea",
                  verified: true,
                  verification_reason: "EXACT_SUBSTRING",
                  similarity_score: 1.0,
                  page_start: 1,
                  page_end: 1,
                  paragraph_start: 1,
                  paragraph_end: 1,
                },
              ],
              verification_status: "VERIFIED",
              unverified_claims_detected: false,
              provider: "gemini",
              model: "gemini-2.0-flash",
              usage: { prompt_tokens: 100, completion_tokens: 55, total_tokens: 155 },
            }),
          );
          return;
        }

        if (url === "/internal/v1/compare") {
          const judgments = body["judgments"] as Array<{
            judgment_id: string;
            chunks: Array<{ chunk_id: string; judgment_id: string }>;
          }>;
          const c0 = judgments[0]!.chunks[0]!;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              shared_issues: ["Standard of criminal proof under Section 302 IPC"],
              divergences: [
                {
                  topic: "Evidentiary sufficiency",
                  analysis: "First judgment affirms conviction; second orders acquittal.",
                  judgment_ids: judgments.map((j) => j.judgment_id),
                },
              ],
              precedents_cross_cited: ["Sharad Birdhichand Sarda v. State of Maharashtra"],
              synthesis: "Both judgments apply consistent mens rea tests with differing factual proof.",
              citations: [
                {
                  chunk_id: c0.chunk_id,
                  judgment_id: c0.judgment_id,
                  quoted_text: "Section 302 IPC intention was proved beyond reasonable doubt",
                  claim: "First judgment test",
                  verified: true,
                  verification_reason: "EXACT_SUBSTRING",
                  similarity_score: 1.0,
                  page_start: 1,
                  page_end: 1,
                  paragraph_start: 1,
                  paragraph_end: 1,
                },
              ],
              verification_status: "VERIFIED",
              unverified_claims_detected: false,
              provider: "gemini",
              model: "gemini-2.0-flash",
              usage: { prompt_tokens: 140, completion_tokens: 70, total_tokens: 210 },
            }),
          );
          return;
        }

        if (url === "/internal/v1/extract-entities-timeline") {
          const reqChunks = body["chunks"] as Array<{ chunk_id: string }>;
          const cid = reqChunks[0]!.chunk_id;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              judgment_id: body["judgment_id"],
              entities: [
                {
                  entity_type: "SECTION",
                  name: "Section 302 IPC",
                  normalized_name: "Indian Penal Code, 1860 - Section 302",
                  context_snippet: "Section 302 IPC intention was proved",
                  chunk_id: cid,
                  page_number: 1,
                  confidence: 0.95,
                  verified: true,
                },
              ],
              timeline: [
                {
                  event_date: "2024-03-15",
                  sort_order: 1,
                  title: "Final Judgment Pronounced",
                  description: "Supreme Court pronounced final verdict in criminal appeal.",
                  source_quote: "Supreme Court upheld Section 302 IPC",
                  chunk_id: cid,
                  page_number: 1,
                  verified: true,
                },
              ],
              verification_status: "VERIFIED",
              provider: "gemini",
              model: "gemini-2.0-flash",
              usage: { prompt_tokens: 90, completion_tokens: 50, total_tokens: 140 },
            }),
          );
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => {
      aiStubServer.listen(0, "127.0.0.1", () => {
        const addr = aiStubServer.address() as { port: number };
        aiStubUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => aiStubServer.close(() => resolve()));
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await redis.quit();
    await prisma.$disconnect();
  });

  it("renders valid multi-page A4 PDF buffer from markdown safely", () => {
    const longMd = [
      "# Constitutional Law Summary",
      "## Key Findings",
      ...Array.from({ length: 70 }, (_, idx) => `- Finding ${idx + 1}: Article 21 and Section 302 IPC discussion.`),
    ].join("\n");
    const pdf = renderMarkdownToPdfBuffer(longMd, "Synthetic Legal Report");
    expect(pdf.subarray(0, 8).toString("utf8")).toBe("%PDF-1.4");
    expect(pdf.toString("utf8")).toContain("/Count 2");
  });

  it("supports summarization, comparison, entities/timeline caching, dashboard real metrics, PDF/Markdown report export, and strict ownership", async () => {
    const env = { ...baseEnv, AI_SERVICE_URL: aiStubUrl };
    const app = createApp({ prisma, redis, env, s3, logger, rateLimitPrefix });

    const ownerEmail = `p4-owner-${randomUUID()}@example.com`;
    const otherEmail = `p4-other-${randomUUID()}@example.com`;

    const ownerReg = await request(app).post("/api/v1/auth/register").send({
      email: ownerEmail,
      fullName: "Phase 4 Owner",
      password: "StrongPassword!123",
    });
    expect(ownerReg.status).toBe(201);
    const ownerToken = ownerReg.body.accessToken as string;
    const ownerId = ownerReg.body.user.id as string;
    createdUserIds.push(ownerId);

    const otherReg = await request(app).post("/api/v1/auth/register").send({
      email: otherEmail,
      fullName: "Phase 4 Other",
      password: "StrongPassword!123",
    });
    expect(otherReg.status).toBe(201);
    const otherToken = otherReg.body.accessToken as string;
    createdUserIds.push(otherReg.body.user.id as string);

    const j1 = await prisma.judgment.create({
      data: {
        userId: ownerId,
        visibility: "PRIVATE",
        status: "COMPLETED",
        originalFilename: "appeal1.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 1200,
        sha256Checksum: randomUUID().replace(/-/g, "") + "a".repeat(32),
        objectKey: `users/${ownerId}/judgments/${randomUUID()}.pdf`,
        caseTitle: "State v. Alpha",
        courtName: "Supreme Court of India",
        neutralCitation: "2024 INSC 501",
      },
    });
    const j2 = await prisma.judgment.create({
      data: {
        userId: ownerId,
        visibility: "PRIVATE",
        status: "COMPLETED",
        originalFilename: "appeal2.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 1400,
        sha256Checksum: randomUUID().replace(/-/g, "") + "b".repeat(32),
        objectKey: `users/${ownerId}/judgments/${randomUUID()}.pdf`,
        caseTitle: "State v. Beta",
        courtName: "High Court of Delhi",
        neutralCitation: "2024 DHC 212",
      },
    });

    await prisma.judgmentChunk.createMany({
      data: [
        {
          judgmentId: j1.id,
          userId: ownerId,
          chunkIndex: 0,
          content: "Supreme Court upheld Section 302 IPC intention was proved beyond reasonable doubt.",
          pageStart: 1,
          pageEnd: 1,
          paragraphStart: 1,
          paragraphEnd: 1,
          charStart: 0,
          charEnd: 82,
        },
        {
          judgmentId: j2.id,
          userId: ownerId,
          chunkIndex: 0,
          content: "High Court examined circumstantial links and ordered acquittal under Section 302 IPC.",
          pageStart: 1,
          pageEnd: 1,
          paragraphStart: 1,
          paragraphEnd: 1,
          charStart: 0,
          charEnd: 86,
        },
      ],
    });

    // Propagate 402 provider error cleanly on summarize
    failSummarize = true;
    const quotaFail = await request(app)
      .post(`/api/v1/judgments/${j1.id}/summarize`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(quotaFail.status).toBe(402);
    expect(quotaFail.body.error.code).toBe("PROVIDER_QUOTA_EXCEEDED");
    failSummarize = false;

    // Summarize first call + cached second call
    const sumRes1 = await request(app)
      .post(`/api/v1/judgments/${j1.id}/summarize`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(sumRes1.status).toBe(200);
    expect(sumRes1.body.summary.cached).toBe(false);
    expect(sumRes1.body.summary.verificationStatus).toBe("VERIFIED");

    const sumRes2 = await request(app)
      .post(`/api/v1/judgments/${j1.id}/summarize`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(sumRes2.status).toBe(200);
    expect(sumRes2.body.summary.cached).toBe(true);

    // Other user blocked strictly
    const otherSumRes = await request(app)
      .get(`/api/v1/judgments/${j1.id}/summary`)
      .set("Authorization", `Bearer ${otherToken}`);
    expect(otherSumRes.status).toBe(404);

    // Multi-judgment compare
    const compareRes = await request(app)
      .post("/api/v1/judgments/compare")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ judgmentIds: [j1.id, j2.id], focusQuestion: "Compare proof threshold" });
    expect(compareRes.status).toBe(200);
    expect(compareRes.body.judgments).toHaveLength(2);
    expect(compareRes.body.verificationStatus).toBe("VERIFIED");

    // Entities + Timeline extraction (first uncached, second cached)
    const entRes = await request(app)
      .get(`/api/v1/judgments/${j1.id}/entities`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(entRes.status).toBe(200);
    expect(entRes.body.cached).toBe(false);
    expect(entRes.body.entities[0].name).toBe("Section 302 IPC");

    const tlRes = await request(app)
      .get(`/api/v1/judgments/${j1.id}/timeline`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(tlRes.status).toBe(200);
    expect(tlRes.body.cached).toBe(true);
    expect(tlRes.body.timeline[0].eventDate).toBe("2024-03-15");

    // Export Markdown & PDF report + download + delete
    const mdExport = await request(app)
      .post("/api/v1/reports/export")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        title: "Murder Appeal Synthesis Memo",
        format: "MARKDOWN",
        summaryJudgmentId: j1.id,
        judgmentIds: [j1.id, j2.id],
        customNotes: "Key takeaway for oral submission.",
      });
    expect(mdExport.status).toBe(201);
    expect(mdExport.body.contentMarkdown).toContain("Murder Appeal Synthesis Memo");
    expect(mdExport.body.contentMarkdown).toContain("Section 302 IPC");

    const pdfExport = await request(app)
      .post("/api/v1/reports/export")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        title: "Murder Appeal Brief PDF",
        format: "PDF",
        summaryJudgmentId: j1.id,
      });
    expect(pdfExport.status).toBe(201);
    const pdfReportId = pdfExport.body.report.id as string;

    const dlPdf = await request(app)
      .get(`/api/v1/reports/${pdfReportId}/download`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(dlPdf.status).toBe(200);
    expect(dlPdf.headers["content-type"]).toContain("application/pdf");
    expect(Buffer.from(dlPdf.body).subarray(0, 8).toString("utf8")).toBe("%PDF-1.4");

    const otherDl = await request(app)
      .get(`/api/v1/reports/${pdfReportId}/download`)
      .set("Authorization", `Bearer ${otherToken}`);
    expect(otherDl.status).toBe(404);

    // Dashboard real-data counts
    const dashRes = await request(app)
      .get("/api/v1/dashboard/summary")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.metrics.totalJudgments).toBe(2);
    expect(dashRes.body.metrics.completedJudgments).toBe(2);
    expect(dashRes.body.metrics.summariesGenerated).toBe(1);
    expect(dashRes.body.metrics.reportsExported).toBe(2);

    const otherDash = await request(app)
      .get("/api/v1/dashboard/summary")
      .set("Authorization", `Bearer ${otherToken}`);
    expect(otherDash.status).toBe(200);
    expect(otherDash.body.metrics.totalJudgments).toBe(0);
    expect(otherDash.body.metrics.reportsExported).toBe(0);

    // Cleanup PDF report object in S3 cleanly
    const delPdf = await request(app)
      .delete(`/api/v1/reports/${pdfReportId}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(delPdf.status).toBe(200);
  });
});
