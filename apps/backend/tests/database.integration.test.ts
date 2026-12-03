import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrismaClient } from "../src/lib/prisma.js";
import { getTestEnv } from "./test-helpers.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("Backend Prisma & PostgreSQL Integration Tests", () => {
  const env = getTestEnv();
  const prisma = createPrismaClient(env.DATABASE_URL);
  const createdUserIds: string[] = [];
  const createdAuditIds: string[] = [];

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    if (createdAuditIds.length > 0) {
      await prisma.auditLog.deleteMany({
        where: { id: { in: createdAuditIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    await prisma.$disconnect();
  });

  it("confirms pgvector extension is installed in PostgreSQL", async () => {
    const rows = await prisma.$queryRaw<Array<{ extname: string }>>`
      SELECT extname FROM pg_extension WHERE extname = 'vector';
    `;
    expect(rows).toEqual([{ extname: "vector" }]);
  });

  it("creates User with UUID primary key and enforces unique email constraint", async () => {
    const email = `prisma-test-${crypto.randomUUID()}@example.com`;
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: "$argon2id$v=19$m=65536,t=3,p=4$test-hash",
        fullName: "Test Counsel",
      },
    });
    createdUserIds.push(user.id);

    expect(user.id).toMatch(UUID_REGEX);
    expect(user.role).toBe("USER");
    expect(user.isActive).toBe(true);

    await expect(
      prisma.user.create({
        data: {
          email,
          passwordHash: "$argon2id$v=19$m=65536,t=3,p=4$other-hash",
          fullName: "Duplicate Counsel",
        },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("cascades RefreshSession deletion and preserves AuditLog with actorUserId=null on User delete", async () => {
    const email = `cascade-test-${crypto.randomUUID()}@example.com`;
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: "$argon2id$v=19$m=65536,t=3,p=4$test-hash",
        fullName: "Cascade Test User",
      },
    });

    const session = await prisma.refreshSession.create({
      data: {
        userId: user.id,
        familyId: crypto.randomUUID(),
        tokenHash: crypto.randomBytes(32).toString("hex"),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });

    const audit = await prisma.auditLog.create({
      data: {
        actorUserId: user.id,
        action: "TEST_DATABASE_EVENT",
        resourceType: "user",
        resourceId: user.id,
        requestId: "db-test-req-1",
        metadataJson: { source: "integration-test" },
      },
    });
    createdAuditIds.push(audit.id);

    await prisma.user.delete({ where: { id: user.id } });

    const remainingSession = await prisma.refreshSession.findUnique({
      where: { id: session.id },
    });
    expect(remainingSession).toBeNull();

    const preservedAudit = await prisma.auditLog.findUnique({
      where: { id: audit.id },
    });
    expect(preservedAudit).not.toBeNull();
    expect(preservedAudit?.actorUserId).toBeNull();
    expect(preservedAudit?.action).toBe("TEST_DATABASE_EVENT");
  });
});
