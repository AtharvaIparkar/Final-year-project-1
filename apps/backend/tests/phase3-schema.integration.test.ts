import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createPrismaClient } from "../src/lib/prisma.js";
import { getTestEnv } from "./test-helpers.js";

describe("Phase 3 schema integration (Workspaces, ChatSessions, Messages & Citations)", () => {
  const env = getTestEnv();
  const prisma = createPrismaClient(env.DATABASE_URL);
  const createdUserIds: string[] = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await prisma.$disconnect();
  });

  it("enforces workspace ownership, unique workspace-judgment membership, and preserves citations cleanly on judgment deletion", async () => {
    const user = await prisma.user.create({
      data: {
        email: `p3-schema-${randomUUID()}@example.com`,
        fullName: "Phase 3 Schema User",
        passwordHash: "unused",
        role: "USER",
      },
      select: { id: true },
    });
    createdUserIds.push(user.id);

    const workspace = await prisma.workspace.create({
      data: {
        userId: user.id,
        name: "Criminal Appeals 2024",
        description: "IPC Section 302 research folder",
      },
    });

    const judgment = await prisma.judgment.create({
      data: {
        userId: user.id,
        visibility: "PRIVATE",
        status: "COMPLETED",
        originalFilename: "appeal.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 1024,
        sha256Checksum: "b".repeat(64),
        objectKey: `users/${user.id}/judgments/${randomUUID()}.pdf`,
      },
    });

    const chunk = await prisma.judgmentChunk.create({
      data: {
        judgmentId: judgment.id,
        userId: user.id,
        chunkIndex: 0,
        content: "Section 302 IPC holding text.",
        pageStart: 1,
        pageEnd: 1,
        charStart: 0,
        charEnd: 29,
      },
    });

    await prisma.workspaceJudgment.create({
      data: { workspaceId: workspace.id, judgmentId: judgment.id },
    });
    await expect(
      prisma.workspaceJudgment.create({
        data: { workspaceId: workspace.id, judgmentId: judgment.id },
      }),
    ).rejects.toThrow();

    const session = await prisma.chatSession.create({
      data: {
        userId: user.id,
        workspaceId: workspace.id,
        title: "Section 302 Inquiry",
      },
    });

    const assistantMsg = await prisma.chatMessage.create({
      data: {
        sessionId: session.id,
        userId: user.id,
        role: "ASSISTANT",
        content: "Cited passage [chunk:0].",
        provider: "gemini",
        model: "gemini-2.0-flash",
        verificationStatus: "VERIFIED",
        citations: {
          create: {
            chunkId: chunk.id,
            judgmentId: judgment.id,
            citedChunkRef: chunk.id,
            quotedText: "Section 302 IPC holding text.",
            verified: true,
            verificationReason: "EXACT_SUBSTRING",
            similarityScore: 1.0,
            pageStart: 1,
            pageEnd: 1,
          },
        },
      },
      include: { citations: true },
    });
    expect(assistantMsg.citations).toHaveLength(1);

    // Deleting judgment removes WorkspaceJudgment link via Cascade, sets citation chunkId/judgmentId to null safely
    await prisma.judgment.delete({ where: { id: judgment.id } });

    const remainingLinks = await prisma.workspaceJudgment.count({ where: { workspaceId: workspace.id } });
    expect(remainingLinks).toBe(0);

    const survivingCitation = await prisma.messageCitation.findUniqueOrThrow({
      where: { id: assistantMsg.citations[0]!.id },
    });
    expect(survivingCitation.chunkId).toBeNull();
    expect(survivingCitation.judgmentId).toBeNull();
    expect(survivingCitation.citedChunkRef).toBe(chunk.id);
  });
});
