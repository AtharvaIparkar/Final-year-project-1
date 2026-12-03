import crypto from "node:crypto";
import { Writable } from "node:stream";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createLogger } from "../src/lib/logger.js";
import { createPrismaClient } from "../src/lib/prisma.js";
import { createRedisClient } from "../src/lib/redis.js";
import { createS3Client } from "../src/lib/s3.js";
import {
  REFRESH_COOKIE_NAME,
  hashRefreshToken,
} from "../src/modules/auth/token.service.js";
import { getTestEnv } from "./test-helpers.js";

function extractCookieValue(setCookieHeaders: string[] | string | undefined, name: string): {
  rawHeader: string;
  cookiePair: string;
  value: string;
} {
  const list = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  const match = list.find((entry) => entry.startsWith(`${name}=`));
  if (!match) {
    throw new Error(`Expected cookie ${name} in Set-Cookie headers: ${JSON.stringify(list)}`);
  }
  const cookiePair = match.split(";")[0] ?? "";
  const value = cookiePair.slice(name.length + 1);
  return { rawHeader: match, cookiePair, value };
}

describe("Backend Auth, Refresh Rotation, Reuse Detection & RBAC Integration Tests", () => {
  const env = getTestEnv();
  const prisma = createPrismaClient(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);
  const s3 = createS3Client(env);
  const testRunId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const rateLimitPrefix = `lra:test-auth-rl:${testRunId}:`;

  const capturedLogs: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      capturedLogs.push(chunk.toString());
      callback();
    },
  });
  const logger = createLogger("info", logStream);

  const app = createApp({
    env,
    logger,
    prisma,
    redis,
    s3,
    rateLimitMax: 200,
    rateLimitPrefix,
    authRateLimitMax: 100,
    authRateLimitPrefix: `${rateLimitPrefix}auth:`,
  });

  const createdUserIds: string[] = [];

  function uniqueEmail(prefix: string): string {
    return `${prefix}-${crypto.randomUUID()}@example.com`;
  }

  beforeAll(async () => {
    await prisma.$connect();
    await redis.ping();
  });

  beforeEach(() => {
    capturedLogs.length = 0;
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.auditLog.deleteMany({
        where: { actorUserId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    const keys = await redis.keys(`${rateLimitPrefix}*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  });

  it("registers a user with USER role, hashes with Argon2id, sets httpOnly cookie, and prevents role escalation or duplicates", async () => {
    const email = uniqueEmail("reg");
    const upperEmail = `  ${email.toUpperCase()}  `;
    const password = "CounselPass!2026";

    const res = await request(app)
      .post("/api/v1/auth/register")
      .set("X-Request-Id", "auth-reg-1")
      .send({
        email: upperEmail,
        password,
        fullName: "Advocate Meera Nair",
        role: "ADMIN", // must be ignored
      });

    expect(res.status).toBe(201);
    expect(res.body.user.email).toBe(email);
    expect(res.body.user.role).toBe("USER");
    expect(res.body.user.passwordHash).toBeUndefined();
    expect(typeof res.body.accessToken).toBe("string");
    createdUserIds.push(res.body.user.id);

    const cookie = extractCookieValue(res.headers["set-cookie"], REFRESH_COOKIE_NAME);
    expect(cookie.rawHeader).toContain("HttpOnly");
    expect(cookie.rawHeader).toContain("SameSite=Lax");
    expect(cookie.rawHeader).toContain("Path=/api/v1/auth");
    expect(cookie.rawHeader).not.toContain("Secure");

    const dbUser = await prisma.user.findUnique({ where: { id: res.body.user.id } });
    expect(dbUser?.passwordHash.startsWith("$argon2id$")).toBe(true);
    expect(dbUser?.passwordHash).not.toBe(password);

    const sessions = await prisma.refreshSession.findMany({
      where: { userId: res.body.user.id },
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.tokenHash).toBe(hashRefreshToken(cookie.value));
    expect(sessions[0]?.tokenHash).not.toBe(cookie.value);

    const regAudit = await prisma.auditLog.findFirst({
      where: { actorUserId: res.body.user.id, action: "AUTH_REGISTER" },
    });
    expect(regAudit).not.toBeNull();

    // Duplicate email returns 409
    const dupRes = await request(app).post("/api/v1/auth/register").send({
      email,
      password,
      fullName: "Duplicate Attempt",
    });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe("EMAIL_ALREADY_EXISTS");

    // Validation failure returns 400
    const badRes = await request(app).post("/api/v1/auth/register").send({
      email: "not-an-email",
      password: "123",
      fullName: "A",
    });
    expect(badRes.status).toBe(400);
    expect(badRes.body.error.code).toBe("VALIDATION_ERROR");

    const logs = capturedLogs.join("");
    expect(logs).not.toContain(password);
    expect(logs).not.toContain(res.body.accessToken);
    expect(logs).not.toContain(cookie.value);
  });

  it("handles login, generic failure responses, inactive user rejection, and secret-free logs", async () => {
    const email = uniqueEmail("login");
    const password = "ValidPassword!2026";
    const reg = await request(app).post("/api/v1/auth/register").send({
      email,
      password,
      fullName: "Rohan Verma",
    });
    createdUserIds.push(reg.body.user.id);

    const okLogin = await request(app).post("/api/v1/auth/login").send({
      email: email.toUpperCase(),
      password,
    });
    expect(okLogin.status).toBe(200);
    expect(typeof okLogin.body.accessToken).toBe("string");
    expect(okLogin.body.user.passwordHash).toBeUndefined();
    const loginCookie = extractCookieValue(okLogin.headers["set-cookie"], REFRESH_COOKIE_NAME);

    const wrongPw = await request(app).post("/api/v1/auth/login").send({
      email,
      password: "WrongPassword!999",
    });
    expect(wrongPw.status).toBe(401);
    expect(wrongPw.body.error.code).toBe("INVALID_CREDENTIALS");

    const unknownEmail = await request(app).post("/api/v1/auth/login").send({
      email: uniqueEmail("missing"),
      password: "WrongPassword!999",
    });
    expect(unknownEmail.status).toBe(401);
    expect(unknownEmail.body.error.code).toBe("INVALID_CREDENTIALS");
    expect(unknownEmail.body.error.message).toBe(wrongPw.body.error.message);

    const failedAudit = await prisma.auditLog.findFirst({
      where: { actorUserId: reg.body.user.id, action: "AUTH_LOGIN_FAILED" },
    });
    expect(failedAudit).not.toBeNull();

    // Inactive user cannot log in
    await prisma.user.update({
      where: { id: reg.body.user.id },
      data: { isActive: false },
    });
    const inactiveRes = await request(app).post("/api/v1/auth/login").send({
      email,
      password,
    });
    expect(inactiveRes.status).toBe(401);
    expect(inactiveRes.body.error.code).toBe("ACCOUNT_INACTIVE");

    const logs = capturedLogs.join("");
    expect(logs).not.toContain(password);
    expect(logs).not.toContain(okLogin.body.accessToken);
    expect(logs).not.toContain(loginCookie.value);
  });

  it("enforces JWT authentication (401) and RBAC role authorization (403 vs 200)", async () => {
    const userEmail = uniqueEmail("rbac-user");
    const userReg = await request(app).post("/api/v1/auth/register").send({
      email: userEmail,
      password: "RbacUserPass!2026",
      fullName: "Standard User",
    });
    createdUserIds.push(userReg.body.user.id);

    const noAuth = await request(app).get("/api/v1/auth/me");
    expect(noAuth.status).toBe(401);

    const badJwt = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", "Bearer invalid.jwt.token");
    expect(badJwt.status).toBe(401);

    const meRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${userReg.body.accessToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.email).toBe(userEmail);
    expect(meRes.body.user.passwordHash).toBeUndefined();

    // USER blocked from ADMIN route -> 403
    const userOnAdmin = await request(app)
      .get("/api/v1/auth/admin-check")
      .set("Authorization", `Bearer ${userReg.body.accessToken}`);
    expect(userOnAdmin.status).toBe(403);
    expect(userOnAdmin.body.error.code).toBe("FORBIDDEN");

    // ADMIN allowed on ADMIN route -> 200
    const adminEmail = uniqueEmail("rbac-admin");
    const adminReg = await request(app).post("/api/v1/auth/register").send({
      email: adminEmail,
      password: "RbacAdminPass!2026",
      fullName: "Admin User",
    });
    createdUserIds.push(adminReg.body.user.id);
    await prisma.user.update({
      where: { id: adminReg.body.user.id },
      data: { role: "ADMIN" },
    });

    const adminLogin = await request(app).post("/api/v1/auth/login").send({
      email: adminEmail,
      password: "RbacAdminPass!2026",
    });
    expect(adminLogin.status).toBe(200);

    const adminOnAdmin = await request(app)
      .get("/api/v1/auth/admin-check")
      .set("Authorization", `Bearer ${adminLogin.body.accessToken}`);
    expect(adminOnAdmin.status).toBe(200);
    expect(adminOnAdmin.body).toEqual({ ok: true, role: "ADMIN" });
  });

  it("rotates refresh tokens, revokes entire family on old token reuse, and rejects expired sessions", async () => {
    const email = uniqueEmail("rotate");
    const reg = await request(app).post("/api/v1/auth/register").send({
      email,
      password: "RotatePass!2026",
      fullName: "Rotation Tester",
    });
    createdUserIds.push(reg.body.user.id);

    const initialCookie = extractCookieValue(reg.headers["set-cookie"], REFRESH_COOKIE_NAME);

    // 1. Valid refresh rotates token
    const refresh1 = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", initialCookie.cookiePair);
    expect(refresh1.status).toBe(200);
    expect(typeof refresh1.body.accessToken).toBe("string");
    const rotatedCookie = extractCookieValue(refresh1.headers["set-cookie"], REFRESH_COOKIE_NAME);
    expect(rotatedCookie.value).not.toBe(initialCookie.value);

    // 2. Reuse of old token fails with 401 and revokes entire family
    const replayOld = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", initialCookie.cookiePair);
    expect(replayOld.status).toBe(401);
    expect(replayOld.body.error.code).toBe("REFRESH_REUSE_DETECTED");

    const reuseAudit = await prisma.auditLog.findFirst({
      where: { actorUserId: reg.body.user.id, action: "AUTH_REFRESH_REUSE_DETECTED" },
    });
    expect(reuseAudit).not.toBeNull();

    // 3. Even the legitimately rotated newer token must now fail because its family was revoked
    const afterFamilyRevoke = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", rotatedCookie.cookiePair);
    expect(afterFamilyRevoke.status).toBe(401);

    // 4. Expired refresh session is rejected
    const loginRes = await request(app).post("/api/v1/auth/login").send({
      email,
      password: "RotatePass!2026",
    });
    const freshCookie = extractCookieValue(loginRes.headers["set-cookie"], REFRESH_COOKIE_NAME);
    await prisma.refreshSession.updateMany({
      where: { tokenHash: hashRefreshToken(freshCookie.value) },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const expiredRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", freshCookie.cookiePair);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe("REFRESH_EXPIRED");
  });

  it("allows strictly one winner across three concurrent refresh requests against real PostgreSQL", async () => {
    const email = uniqueEmail("concurrent");
    const reg = await request(app).post("/api/v1/auth/register").send({
      email,
      password: "ConcurrentPass!2026",
      fullName: "Concurrency Tester",
    });
    createdUserIds.push(reg.body.user.id);

    const cookie = extractCookieValue(reg.headers["set-cookie"], REFRESH_COOKIE_NAME);
    const originalSession = await prisma.refreshSession.findUnique({
      where: { tokenHash: hashRefreshToken(cookie.value) },
    });
    expect(originalSession).not.toBeNull();

    const responses = await Promise.all([
      request(app).post("/api/v1/auth/refresh").set("Cookie", cookie.cookiePair),
      request(app).post("/api/v1/auth/refresh").set("Cookie", cookie.cookiePair),
      request(app).post("/api/v1/auth/refresh").set("Cookie", cookie.cookiePair),
    ]);

    const successes = responses.filter((r) => r.status === 200);
    const failures = responses.filter((r) => r.status === 401);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(2);

    // Racing the same token revokes the entire family once concurrent reuse is observed.
    const familySessions = await prisma.refreshSession.findMany({
      where: { familyId: originalSession!.familyId },
    });
    expect(familySessions.length).toBeGreaterThanOrEqual(2);
    expect(familySessions.every((s) => s.revokedAt !== null)).toBe(true);
  });

  it("revokes only current session on logout and revokes only own active sessions on /revoke-sessions", async () => {
    const emailA = uniqueEmail("revoke-a");
    const regA = await request(app).post("/api/v1/auth/register").send({
      email: emailA,
      password: "RevokePass!2026",
      fullName: "User Alpha",
    });
    createdUserIds.push(regA.body.user.id);
    const cookieA1 = extractCookieValue(regA.headers["set-cookie"], REFRESH_COOKIE_NAME);

    // Login second session for User Alpha and logout only the first
    const loginA2 = await request(app).post("/api/v1/auth/login").send({
      email: emailA,
      password: "RevokePass!2026",
    });
    const cookieA2 = extractCookieValue(loginA2.headers["set-cookie"], REFRESH_COOKIE_NAME);

    const logoutRes = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", cookieA1.cookiePair);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body).toEqual({ loggedOut: true });

    const refreshAfterLogout = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", cookieA1.cookiePair);
    expect(refreshAfterLogout.status).toBe(401);

    // Second user Beta remains unaffected when Alpha calls /revoke-sessions
    const emailB = uniqueEmail("revoke-b");
    const regB = await request(app).post("/api/v1/auth/register").send({
      email: emailB,
      password: "RevokePass!2026",
      fullName: "User Beta",
    });
    createdUserIds.push(regB.body.user.id);
    const cookieB = extractCookieValue(regB.headers["set-cookie"], REFRESH_COOKIE_NAME);

    const revokeAllRes = await request(app)
      .post("/api/v1/auth/revoke-sessions")
      .set("Authorization", `Bearer ${loginA2.body.accessToken}`);
    expect(revokeAllRes.status).toBe(200);
    expect(revokeAllRes.body.revokedCount).toBe(1);

    const alphaA2AfterRevoke = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", cookieA2.cookiePair);
    expect(alphaA2AfterRevoke.status).toBe(401);

    const betaAfterAlphaRevoke = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", cookieB.cookiePair);
    expect(betaAfterAlphaRevoke.status).toBe(200);
  });

  it("enforces Redis auth rate limiting on /api/v1/auth/login (429)", async () => {
    const burstPrefix = `lra:test-auth-burst:${Date.now()}:`;
    const limitedApp = createApp({
      env,
      logger,
      prisma,
      redis,
      s3,
      rateLimitMax: 100,
      rateLimitPrefix: burstPrefix,
      authRateLimitMax: 3,
      authRateLimitPrefix: `${burstPrefix}auth:`,
    });

    try {
      const payload = { email: uniqueEmail("rl"), password: "wrong-password" };
      const r1 = await request(limitedApp).post("/api/v1/auth/login").send(payload);
      const r2 = await request(limitedApp).post("/api/v1/auth/login").send(payload);
      const r3 = await request(limitedApp).post("/api/v1/auth/login").send(payload);
      const r4 = await request(limitedApp).post("/api/v1/auth/login").send(payload);

      expect(r1.status).toBe(401);
      expect(r2.status).toBe(401);
      expect(r3.status).toBe(401);
      expect(r4.status).toBe(429);
      expect(r4.body.error.code).toBe("RATE_LIMITED");
    } finally {
      const keys = await redis.keys(`${burstPrefix}*`);
      if (keys.length > 0) {
        await redis.del(...keys);
      }
    }
  });
});
