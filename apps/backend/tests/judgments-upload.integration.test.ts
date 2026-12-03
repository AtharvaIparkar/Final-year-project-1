import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { DeleteObjectCommand, HeadObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createLogger } from "../src/lib/logger.js";
import { createPrismaClient } from "../src/lib/prisma.js";
import { createRedisClient } from "../src/lib/redis.js";
import { createS3Client } from "../src/lib/s3.js";
import {
  buildIngestionJobId,
  createIngestionQueues,
  type IngestionQueues,
} from "../src/modules/ingestion/ingestion.queue.js";
import {
  sanitizeUploadFilename,
  updateJudgmentMetadataBodySchema,
} from "../src/modules/judgments/judgment.schemas.js";
import {
  buildJudgmentObjectKey,
  createJudgmentStorage,
} from "../src/modules/judgments/judgment.storage.js";
import { getTestEnv } from "./test-helpers.js";

function makeSyntheticPdfBuffer(label: string, extraBytes = 0): Buffer {
  const header = `%PDF-1.7\n% Synthetic Legal Research Test Document (${label})\n1 0 obj\n<< /Type /Catalog >>\nendobj\n`;
  const padding = extraBytes > 0 ? `% ${"A".repeat(extraBytes)}\n` : "";
  const footer = "%%EOF\n";
  return Buffer.from(`${header}${padding}${footer}`, "utf8");
}

describe("Phase 2 Plan 2.5 Judgment Upload, S3 Storage, Outbox & Lifecycle Integration", () => {
  const baseEnv = getTestEnv();
  const prisma = createPrismaClient(baseEnv.DATABASE_URL);
  const redis = createRedisClient(baseEnv.REDIS_URL);
  const s3 = createS3Client(baseEnv);
  const logger = createLogger("silent");
  const testRunId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const rateLimitPrefix = `lra:test-judgments-rl:${testRunId}:`;
  const bullPrefix = `lra_test_bull_${testRunId}`;

  const createdUserIds: string[] = [];
  const createdOutboxIds: string[] = [];
  const uploadedObjectKeys: string[] = [];

  let aiMockServer: http.Server;
  let aiMockBaseUrl = "";
  let aiValidatorBehavior: "valid" | "encrypted" | "page_limit" | "down" = "valid";
  let lastAiAuthHeader: string | undefined;
  let lastAiRequestId: string | undefined;

  let queues: IngestionQueues;
  let userAToken = "";
  let userAId = "";
  let userBToken = "";
  let userBId = "";

  async function createAppWithAi(overrides?: {
    maxUploadMb?: number;
    uploadRateLimitMax?: number;
    queuesOverride?: IngestionQueues;
    storageOverride?: ReturnType<typeof createJudgmentStorage>;
  }) {
    const appEnv = {
      ...baseEnv,
      AI_SERVICE_URL: aiMockBaseUrl,
      ...(overrides?.maxUploadMb ? { MAX_UPLOAD_MB: overrides.maxUploadMb } : {}),
    };
    return createApp({
      env: appEnv,
      logger,
      prisma,
      redis,
      s3,
      rateLimitMax: 500,
      rateLimitPrefix: `${rateLimitPrefix}global:`,
      uploadRateLimitMax: overrides?.uploadRateLimitMax ?? 50,
      uploadRateLimitPrefix: `${rateLimitPrefix}upload:${overrides?.uploadRateLimitMax ?? "std"}:`,
      ingestionQueues: overrides?.queuesOverride ?? queues,
      ...(overrides?.storageOverride ? { judgmentStorage: overrides.storageOverride } : {}),
    });
  }

  beforeAll(async () => {
    aiMockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        lastAiAuthHeader = req.headers["x-internal-token"] as string | undefined;
        lastAiRequestId = req.headers["x-request-id"] as string | undefined;
        const size = Buffer.concat(chunks).length;

        if (req.url !== "/internal/v1/validate-pdf") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "Not found" }));
          return;
        }
        if (aiValidatorBehavior === "encrypted") {
          res.writeHead(422, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "PDF_ENCRYPTED",
                message: "Encrypted or password-protected PDFs are not supported",
              },
            }),
          );
          return;
        }
        if (aiValidatorBehavior === "page_limit") {
          res.writeHead(422, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "PDF_PAGE_LIMIT_EXCEEDED",
                message: "PDF page count (501) exceeds limit of 500",
                details: { page_count: 501, max_pdf_pages: 500 },
              },
            }),
          );
          return;
        }
        if (aiValidatorBehavior === "down") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "Service unavailable" }));
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            valid: true,
            page_count: 3,
            is_encrypted: false,
            file_size_bytes: Math.max(1, size),
          }),
        );
      });
    });

    await new Promise<void>((resolve) => {
      aiMockServer.listen(0, "127.0.0.1", () => {
        const addr = aiMockServer.address() as AddressInfo;
        aiMockBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    queues = createIngestionQueues(baseEnv.REDIS_URL, logger, bullPrefix);

    const bootstrapApp = await createAppWithAi();
    const resA = await request(bootstrapApp)
      .post("/api/v1/auth/register")
      .send({
        email: `p25-user-a-${testRunId}@example.com`,
        password: "StrongPassword!123",
        fullName: "Plan 2.5 User A",
      });
    expect(resA.status).toBe(201);
    userAToken = resA.body.accessToken as string;
    userAId = resA.body.user.id as string;
    createdUserIds.push(userAId);

    const resB = await request(bootstrapApp)
      .post("/api/v1/auth/register")
      .send({
        email: `p25-user-b-${testRunId}@example.com`,
        password: "StrongPassword!123",
        fullName: "Plan 2.5 User B",
      });
    expect(resB.status).toBe(201);
    userBToken = resB.body.accessToken as string;
    userBId = resB.body.user.id as string;
    createdUserIds.push(userBId);
  });

  beforeEach(() => {
    aiValidatorBehavior = "valid";
    lastAiAuthHeader = undefined;
    lastAiRequestId = undefined;
  });

  afterAll(async () => {
    for (const key of uploadedObjectKeys) {
      await s3
        .send(new DeleteObjectCommand({ Bucket: baseEnv.S3_BUCKET, Key: key }))
        .catch(() => undefined);
    }

    if (createdOutboxIds.length > 0) {
      await prisma.outboxEvent
        .deleteMany({ where: { id: { in: createdOutboxIds } } })
        .catch(() => undefined);
    }
    if (createdUserIds.length > 0) {
      await prisma.outboxEvent
        .deleteMany({ where: { userId: { in: createdUserIds } } })
        .catch(() => undefined);
      await prisma.auditLog
        .deleteMany({ where: { actorUserId: { in: createdUserIds } } })
        .catch(() => undefined);
      await prisma.user
        .deleteMany({ where: { id: { in: createdUserIds } } })
        .catch(() => undefined);
    }

    await queues.ingestionQueue.obliterate({ force: true }).catch(() => undefined);
    await queues.cleanupQueue.obliterate({ force: true }).catch(() => undefined);
    await queues.close();

    const rlKeys = await redis.keys(`${rateLimitPrefix}*`);
    if (rlKeys.length > 0) {
      await redis.del(...rlKeys);
    }
    const bullKeys = await redis.keys(`${bullPrefix}*`);
    if (bullKeys.length > 0) {
      await redis.del(...bullKeys);
    }

    await new Promise<void>((resolve) => aiMockServer.close(() => resolve()));
    await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  });

  it("validates schemas, safe filenames, and UUID object keys (blocking traversal)", () => {
    expect(sanitizeUploadFilename("../../secret/../../case file?.pdf")).toBe("case file_.pdf");
    expect(
      updateJudgmentMetadataBodySchema.safeParse({}).success,
    ).toBe(false);
    expect(
      updateJudgmentMetadataBodySchema.safeParse({ judgmentDate: "2024-02-30" }).success,
    ).toBe(false);
    expect(
      updateJudgmentMetadataBodySchema.safeParse({
        caseTitle: "Synthetic Case v. Union",
        judgmentDate: "2024-03-15",
      }).success,
    ).toBe(true);

    expect(() => buildJudgmentObjectKey("../bad", userAId)).toThrow();
    expect(buildJudgmentObjectKey(userAId, userBId)).toBe(
      `users/${userAId}/judgments/${userBId}.pdf`,
    );
  });

  it("rejects unauthenticated requests, invalid extensions/magic bytes, oversized files, and encrypted/page-limit AI rejections cleanly", async () => {
    const app = await createAppWithAi({ maxUploadMb: 1 });
    const pdf = makeSyntheticPdfBuffer("reject-cases");

    const unauth = await request(app)
      .post("/api/v1/judgments/upload")
      .attach("file", pdf, { filename: "unauth.pdf", contentType: "application/pdf" });
    expect(unauth.status).toBe(401);

    const wrongExt = await request(app)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userAToken}`)
      .attach("file", Buffer.from("plain text"), { filename: "notes.txt", contentType: "text/plain" });
    expect(wrongExt.status).toBe(422);
    expect(wrongExt.body.error.code).toBe("INVALID_FILE_TYPE");

    const fakePdf = await request(app)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userAToken}`)
      .attach("file", Buffer.from("<html>fake pdf</html>"), {
        filename: "disguised.pdf",
        contentType: "application/pdf",
      });
    expect(fakePdf.status).toBe(422);
    expect(fakePdf.body.error.code).toBe("INVALID_PDF");

    const oversized = await request(app)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userAToken}`)
      .attach("file", makeSyntheticPdfBuffer("oversized", 1024 * 1024 + 512), {
        filename: "oversized.pdf",
        contentType: "application/pdf",
      });
    expect(oversized.status).toBe(413);
    expect(oversized.body.error.code).toBe("FILE_TOO_LARGE");

    aiValidatorBehavior = "encrypted";
    const encryptedRes = await request(app)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userAToken}`)
      .attach("file", makeSyntheticPdfBuffer("enc"), {
        filename: "enc.pdf",
        contentType: "application/pdf",
      });
    expect(encryptedRes.status).toBe(422);
    expect(encryptedRes.body.error.code).toBe("PDF_ENCRYPTED");

    aiValidatorBehavior = "page_limit";
    const pageLimitRes = await request(app)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userAToken}`)
      .attach("file", makeSyntheticPdfBuffer("pages"), {
        filename: "pages.pdf",
        contentType: "application/pdf",
      });
    expect(pageLimitRes.status).toBe(422);
    expect(pageLimitRes.body.error.code).toBe("PDF_PAGE_LIMIT_EXCEEDED");

    const countA = await prisma.judgment.count({ where: { userId: userAId } });
    expect(countA).toBe(0);

    const listedS3 = await s3.send(
      new ListObjectsV2Command({
        Bucket: baseEnv.S3_BUCKET,
        Prefix: `users/${userAId}/judgments/`,
      }),
    );
    expect(listedS3.Contents ?? []).toHaveLength(0);
  });

  it("uploads valid PDF to SeaweedFS S3, commits Judgment/Outbox/AuditLog, enqueues slim BullMQ job, enforces SHA-256 & cross-user isolation, supports lifecycle routes, and deletes idempotently", async () => {
    const app = await createAppWithAi();
    const pdfBytes = makeSyntheticPdfBuffer("lifecycle-main");

    // 1. Valid Upload -> 202 Accepted
    const uploadRes = await request(app)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userAToken}`)
      .set("X-Request-Id", "req-p25-upload-1")
      .attach("file", pdfBytes, {
        filename: "supreme_court_judgment.pdf",
        contentType: "application/pdf",
      });

    expect(uploadRes.status).toBe(202);
    expect(lastAiAuthHeader).toBe(baseEnv.AI_SERVICE_INTERNAL_TOKEN);
    expect(lastAiRequestId).toBe("req-p25-upload-1");

    const responseText = JSON.stringify(uploadRes.body);
    expect(responseText).not.toContain("objectKey");
    expect(responseText).not.toContain(baseEnv.S3_SECRET_KEY);
    expect(responseText).not.toContain(baseEnv.AI_SERVICE_INTERNAL_TOKEN);

    const judgmentId = uploadRes.body.judgment.id as string;
    const jobId = uploadRes.body.job.id as string;
    const expectedObjectKey = buildJudgmentObjectKey(userAId, judgmentId);
    uploadedObjectKeys.push(expectedObjectKey);

    expect(uploadRes.body.judgment.status).toBe("QUEUED");
    expect(uploadRes.body.judgment.visibility).toBe("PRIVATE");
    expect(uploadRes.body.judgment.pageCount).toBe(3);

    // Confirm SeaweedFS object exists
    const headRes = await s3.send(
      new HeadObjectCommand({ Bucket: baseEnv.S3_BUCKET, Key: expectedObjectKey }),
    );
    expect(headRes.ContentLength).toBe(pdfBytes.length);

    // Confirm BullMQ job in Redis has IDs/key only and zero raw PDF bytes
    const bullJob = await queues.ingestionQueue.getJob(buildIngestionJobId(judgmentId, 1));
    expect(bullJob).toBeTruthy();
    expect(bullJob?.data).toEqual({
      judgmentId,
      ingestionJobId: jobId,
      userId: userAId,
      objectKey: expectedObjectKey,
      requestId: "req-p25-upload-1",
    });

    // Confirm OutboxEvent DISPATCHED and AuditLog persisted
    const outbox = await prisma.outboxEvent.findFirst({
      where: { judgmentId, eventType: "INGEST_JUDGMENT" },
    });
    expect(outbox?.status).toBe("DISPATCHED");
    if (outbox) createdOutboxIds.push(outbox.id);

    const auditUpload = await prisma.auditLog.findFirst({
      where: { actorUserId: userAId, action: "JUDGMENT_UPLOADED", resourceId: judgmentId },
    });
    expect(auditUpload).not.toBeNull();

    // 2. Duplicate SHA-256: same user -> 409; second user -> 202 with separate key
    const dupSameUser = await request(app)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userAToken}`)
      .attach("file", pdfBytes, {
        filename: "duplicate_copy.pdf",
        contentType: "application/pdf",
      });
    expect(dupSameUser.status).toBe(409);
    expect(dupSameUser.body.error.code).toBe("DUPLICATE_JUDGMENT");
    expect(dupSameUser.body.error.details.existingJudgmentId).toBe(judgmentId);

    const userBUpload = await request(app)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userBToken}`)
      .attach("file", pdfBytes, {
        filename: "same_pdf_user_b.pdf",
        contentType: "application/pdf",
      });
    expect(userBUpload.status).toBe(202);
    const userBJudgmentId = userBUpload.body.judgment.id as string;
    expect(userBJudgmentId).not.toBe(judgmentId);
    uploadedObjectKeys.push(buildJudgmentObjectKey(userBId, userBJudgmentId));

    // 3. Cross-user isolation: User B gets 404 across every route for User A's judgment
    expect(
      (await request(app).get(`/api/v1/judgments/${judgmentId}`).set("Authorization", `Bearer ${userBToken}`)).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/api/v1/judgments/${judgmentId}/status`).set("Authorization", `Bearer ${userBToken}`)).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .patch(`/api/v1/judgments/${judgmentId}/metadata`)
          .set("Authorization", `Bearer ${userBToken}`)
          .send({ caseTitle: "Hijack Attempt" })
      ).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/api/v1/judgments/${judgmentId}/file`).set("Authorization", `Bearer ${userBToken}`)).status,
    ).toBe(404);
    expect(
      (await request(app).post(`/api/v1/judgments/${judgmentId}/retry`).set("Authorization", `Bearer ${userBToken}`)).status,
    ).toBe(404);
    expect(
      (await request(app).delete(`/api/v1/judgments/${judgmentId}`).set("Authorization", `Bearer ${userBToken}`)).status,
    ).toBe(404);

    // 4. List, Detail, Status, Metadata PATCH, and File Stream for User A
    const listA = await request(app)
      .get("/api/v1/judgments")
      .set("Authorization", `Bearer ${userAToken}`);
    expect(listA.status).toBe(200);
    expect(listA.body.total).toBe(1);
    expect(listA.body.items[0].id).toBe(judgmentId);

    const detailA = await request(app)
      .get(`/api/v1/judgments/${judgmentId}`)
      .set("Authorization", `Bearer ${userAToken}`);
    expect(detailA.status).toBe(200);
    expect(detailA.body.chunkCount).toBe(0);
    expect(detailA.body.latestJob.id).toBe(jobId);

    const statusA = await request(app)
      .get(`/api/v1/judgments/${judgmentId}/status`)
      .set("Authorization", `Bearer ${userAToken}`);
    expect(statusA.status).toBe(200);
    expect(statusA.body.status).toBe("QUEUED");

    const patchRes = await request(app)
      .patch(`/api/v1/judgments/${judgmentId}/metadata`)
      .set("Authorization", `Bearer ${userAToken}`)
      .send({
        caseTitle: "Rameshwar v. State of UP",
        courtName: "Supreme Court of India",
        judgmentDate: "2024-03-15",
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.judgment.caseTitle).toBe("Rameshwar v. State of UP");
    expect(patchRes.body.judgment.metadataConfidence.case_title).toEqual({
      confidence: 1,
      source: "manual",
    });

    const streamRes = await request(app)
      .get(`/api/v1/judgments/${judgmentId}/file`)
      .set("Authorization", `Bearer ${userAToken}`);
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers["content-type"]).toContain("application/pdf");
    expect(streamRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(Buffer.compare(streamRes.body as Buffer, pdfBytes)).toBe(0);

    // 5. Retry rejects non-FAILED (409), succeeds on FAILED (202)
    const retryConflict = await request(app)
      .post(`/api/v1/judgments/${judgmentId}/retry`)
      .set("Authorization", `Bearer ${userAToken}`);
    expect(retryConflict.status).toBe(409);

    await prisma.judgment.update({
      where: { id: judgmentId },
      data: { status: "FAILED", errorCode: "OCR_FAILED", errorMessage: "Simulated error" },
    });

    const retryOk = await request(app)
      .post(`/api/v1/judgments/${judgmentId}/retry`)
      .set("Authorization", `Bearer ${userAToken}`);
    expect(retryOk.status).toBe(202);
    expect(retryOk.body.judgment.status).toBe("QUEUED");
    expect(retryOk.body.job.attemptCount).toBe(2);

    const retryBullJob = await queues.ingestionQueue.getJob(buildIngestionJobId(judgmentId, 2));
    expect(retryBullJob).toBeTruthy();

    // 6. Delete cleans DB, S3 object, queued BullMQ job, and writes DELETE_S3_OBJECT outbox + audit
    const deleteRes = await request(app)
      .delete(`/api/v1/judgments/${judgmentId}`)
      .set("Authorization", `Bearer ${userAToken}`);
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body).toEqual({ deleted: true, judgmentId });

    await expect(
      s3.send(new HeadObjectCommand({ Bucket: baseEnv.S3_BUCKET, Key: expectedObjectKey })),
    ).rejects.toBeTruthy();

    const deleteOutbox = await prisma.outboxEvent.findFirst({
      where: { judgmentId, eventType: "DELETE_S3_OBJECT" },
    });
    expect(deleteOutbox?.status).toBe("DISPATCHED");

    const auditDelete = await prisma.auditLog.findFirst({
      where: { actorUserId: userAId, action: "JUDGMENT_DELETED", resourceId: judgmentId },
    });
    expect(auditDelete).not.toBeNull();
  });

  it("handles transient Redis enqueue failure (retaining PENDING outbox), idempotent S3 404 delete, transient S3 delete queuing storage-cleanup, and upload rate limit 429", async () => {
    // A. Transient BullMQ enqueue failure retains committed Judgment + PENDING INGEST_JUDGMENT OutboxEvent
    const failingQueue: IngestionQueues = {
      ...queues,
      enqueueIngestion: async () => {
        throw new Error("Redis connection blipped");
      },
      removeQueuedIngestion: queues.removeQueuedIngestion.bind(queues),
      enqueueStorageCleanup: queues.enqueueStorageCleanup.bind(queues),
      close: async () => undefined,
    };
    const appQueueOutage = await createAppWithAi({ queuesOverride: failingQueue });

    const outboxPdf = makeSyntheticPdfBuffer("redis-outage-case");
    const uploadRes = await request(appQueueOutage)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userAToken}`)
      .attach("file", outboxPdf, { filename: "outage.pdf", contentType: "application/pdf" });
    expect(uploadRes.status).toBe(202);
    const outageId = uploadRes.body.judgment.id as string;
    const outageKey = buildJudgmentObjectKey(userAId, outageId);
    uploadedObjectKeys.push(outageKey);

    const pendingIngestOutbox = await prisma.outboxEvent.findFirst({
      where: { judgmentId: outageId, eventType: "INGEST_JUDGMENT" },
    });
    expect(pendingIngestOutbox?.status).toBe("PENDING");

    // B. Delete succeeds cleanly even when S3 object was already removed (404 / NoSuchKey idempotency)
    await s3.send(new DeleteObjectCommand({ Bucket: baseEnv.S3_BUCKET, Key: outageKey }));
    const deleteMissingRes = await request(appQueueOutage)
      .delete(`/api/v1/judgments/${outageId}`)
      .set("Authorization", `Bearer ${userAToken}`);
    expect(deleteMissingRes.status).toBe(200);
    const deleteMissingOutbox = await prisma.outboxEvent.findFirst({
      where: { judgmentId: outageId, eventType: "DELETE_S3_OBJECT" },
    });
    expect(deleteMissingOutbox?.status).toBe("DISPATCHED");

    // C. Delete when S3 transiently fails retains PENDING outbox and enqueues BullMQ storage-cleanup job
    const realStorage = createJudgmentStorage({ s3, bucket: baseEnv.S3_BUCKET, logger });
    let failDelete = false;
    const flakyStorage = {
      ...realStorage,
      deleteObjectBestEffort: async (key: string) => {
        if (failDelete) {
          throw new Error("Transient S3 timeout");
        }
        return realStorage.deleteObjectBestEffort(key);
      },
    };
    const appFlakyS3 = await createAppWithAi({ storageOverride: flakyStorage });
    const flakyRes = await request(appFlakyS3)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userAToken}`)
      .attach("file", makeSyntheticPdfBuffer("flaky-s3-delete"), {
        filename: "flaky_del.pdf",
        contentType: "application/pdf",
      });
    expect(flakyRes.status).toBe(202);
    const flakyId = flakyRes.body.judgment.id as string;
    uploadedObjectKeys.push(buildJudgmentObjectKey(userAId, flakyId));

    failDelete = true;
    const delFlaky = await request(appFlakyS3)
      .delete(`/api/v1/judgments/${flakyId}`)
      .set("Authorization", `Bearer ${userAToken}`);
    expect(delFlaky.status).toBe(200);

    const pendingDelOutbox = await prisma.outboxEvent.findFirst({
      where: { judgmentId: flakyId, eventType: "DELETE_S3_OBJECT" },
    });
    expect(pendingDelOutbox?.status).toBe("PENDING");
    const cleanupJobs = await queues.cleanupQueue.getJobs(["waiting", "delayed", "active"]);
    expect(cleanupJobs.some((j) => j.data.judgmentId === flakyId)).toBe(true);

    // D. Upload Redis rate limiting returns 429 after max burst
    const appRl = await createAppWithAi({ uploadRateLimitMax: 2 });
    aiValidatorBehavior = "encrypted"; // reject cheaply without storing objects
    for (let i = 0; i < 2; i += 1) {
      const r = await request(appRl)
        .post("/api/v1/judgments/upload")
        .set("Authorization", `Bearer ${userAToken}`)
        .attach("file", makeSyntheticPdfBuffer(`rl-${i}`), {
          filename: `rl-${i}.pdf`,
          contentType: "application/pdf",
        });
      expect(r.status).toBe(422);
    }
    const throttled = await request(appRl)
      .post("/api/v1/judgments/upload")
      .set("Authorization", `Bearer ${userAToken}`)
      .attach("file", makeSyntheticPdfBuffer("rl-3"), {
        filename: "rl-3.pdf",
        contentType: "application/pdf",
      });
    expect(throttled.status).toBe(429);
    expect(throttled.body.error.code).toBe("RATE_LIMITED");
  });
});
