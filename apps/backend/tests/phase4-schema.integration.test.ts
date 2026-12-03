import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createPrismaClient } from "../src/lib/prisma.js";
import { getTestEnv } from "./test-helpers.js";

describe("Phase 4 schema integration (Summaries, Entities, Timeline & Reports)", () => {
  const env = getTestEnv();
  const prisma = createPrismaClient(env.DATABASE_URL);
  const createdUserIds: string[] = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await prisma.$disconnect();
  });

  it("persists judgment summaries, legal entities, timeline events, and research reports with safe FK cascade behavior", async () => {
    const user = await prisma.user.create({
      data: {
        email: `p4-schema-${randomUUID()}@example.com`,
        fullName: "Phase 4 Schema User",
        passwordHash: "unused",
        role: "USER",
      },
      select: { id: true },
    });
    createdUserIds.push(user.id);

    const workspace = await prisma.workspace.create({
      data: {
        userId: user.id,
        name: "Constitutional Bench Notes",
      },
    });

    const judgment = await prisma.judgment.create({
      data: {
        userId: user.id,
        visibility: "PRIVATE",
        status: "COMPLETED",
        originalFilename: "bench.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 2048,
        sha256Checksum: "c".repeat(64),
        objectKey: `users/${user.id}/judgments/${randomUUID()}.pdf`,
        analysisExtractedAt: new Date(),
      },
    });

    const chunk = await prisma.judgmentChunk.create({
      data: {
        judgmentId: judgment.id,
        userId: user.id,
        chunkIndex: 0,
        content: "Article 21 protects personal liberty except according to procedure established by law.",
        pageStart: 1,
        pageEnd: 1,
        charStart: 0,
        charEnd: 85,
      },
    });

    const summary = await prisma.judgmentSummary.create({
      data: {
        judgmentId: judgment.id,
        userId: user.id,
        facts: "Challenge to preventive detention order.",
        issuesJson: ["Whether detention complied with Article 21."],
        argumentsJson: { petitioner: ["Procedural violation"], respondent: ["Statutory compliance"] },
        holding: "Writ allowed.",
        ratioDecidendi: "Procedure must be fair, just, and reasonable.",
        citedPrecedentsJson: ["Maneka Gandhi v. Union of India"],
        citationsJson: [{ chunkId: chunk.id, verified: true }],
        verificationStatus: "VERIFIED",
        provider: "gemini",
        model: "gemini-2.0-flash",
      },
    });
    expect(summary.judgmentId).toBe(judgment.id);

    const entity = await prisma.legalEntity.create({
      data: {
        judgmentId: judgment.id,
        userId: user.id,
        chunkId: chunk.id,
        entityType: "PROVISION",
        name: "Article 21",
        normalizedName: "Constitution of India - Article 21",
        contextSnippet: "Article 21 protects personal liberty",
        pageNumber: 1,
        confidence: 0.96,
        verified: true,
      },
    });

    const timeline = await prisma.timelineEvent.create({
      data: {
        judgmentId: judgment.id,
        userId: user.id,
        chunkId: chunk.id,
        eventDate: "2024-02-10",
        sortOrder: 1,
        title: "Detention Order Issued",
        description: "Preventive detention order challenged in High Court.",
        sourceQuote: "Article 21 protects personal liberty",
        pageNumber: 1,
        verified: true,
      },
    });

    // Deleting the referenced chunk nulls chunkId without destroying extracted entities/events
    await prisma.judgmentChunk.delete({ where: { id: chunk.id } });
    const reloadedEntity = await prisma.legalEntity.findUnique({ where: { id: entity.id } });
    const reloadedTimeline = await prisma.timelineEvent.findUnique({ where: { id: timeline.id } });
    expect(reloadedEntity?.chunkId).toBeNull();
    expect(reloadedTimeline?.chunkId).toBeNull();

    const report = await prisma.researchReport.create({
      data: {
        userId: user.id,
        workspaceId: workspace.id,
        title: "Article 21 Synthesis Report",
        format: "MARKDOWN",
        contentMarkdown: "# Article 21 Synthesis Report\n\nVerified summary.",
      },
    });
    expect(report.workspaceId).toBe(workspace.id);
  });
});
