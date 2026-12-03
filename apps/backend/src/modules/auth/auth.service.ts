import crypto from "node:crypto";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { Role } from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { AppError } from "../../middleware/error-handler.js";
import { recordAuditEntry, recordAuditSafe } from "../audit/audit.service.js";
import { toUserDto, type LoginBody, type RegisterBody, type UserDto } from "./auth.schemas.js";
import { hashPassword, verifyPasswordWithDummy } from "./password.service.js";
import {
  generateOpaqueRefreshToken,
  hashRefreshToken,
  parseDurationMs,
  signAccessToken,
} from "./token.service.js";

export interface AuthRequestMeta {
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string;
}

export interface AuthSessionResult {
  user: UserDto;
  accessToken: string;
  refreshToken: string;
  refreshMaxAgeMs: number;
}

export interface RefreshTokenResult {
  accessToken: string;
  refreshToken: string;
  refreshMaxAgeMs: number;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

export async function registerUser(
  prisma: AppPrismaClient,
  env: AppEnv,
  input: RegisterBody,
  meta: AuthRequestMeta,
): Promise<AuthSessionResult> {
  const email = input.email.trim().toLowerCase();
  const existing = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (existing) {
    throw new AppError(409, "EMAIL_ALREADY_EXISTS", "An account with this email already exists");
  }

  const passwordHash = await hashPassword(input.password);
  const refreshMaxAgeMs = parseDurationMs(env.JWT_REFRESH_TTL);
  const refreshExpiresAt = new Date(Date.now() + refreshMaxAgeMs);
  const familyId = crypto.randomUUID();
  const rawRefreshToken = generateOpaqueRefreshToken();
  const tokenHash = hashRefreshToken(rawRefreshToken);

  let createdUser: UserDto;
  try {
    createdUser = await prisma.$transaction(async (tx) => {
      // Force USER role server-side regardless of any extra fields in client input.
      const user = await tx.user.create({
        data: {
          email,
          passwordHash,
          fullName: input.fullName,
          role: "USER",
        },
        select: {
          id: true,
          email: true,
          fullName: true,
          role: true,
          isActive: true,
          createdAt: true,
        },
      });

      await tx.refreshSession.create({
        data: {
          userId: user.id,
          familyId,
          tokenHash,
          userAgent: meta.userAgent,
          ipAddress: meta.ipAddress,
          expiresAt: refreshExpiresAt,
        },
      });

      await recordAuditEntry(tx, {
        actorUserId: user.id,
        action: "AUTH_REGISTER",
        resourceType: "user",
        resourceId: user.id,
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        metadata: { role: user.role },
      });

      return toUserDto(user);
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new AppError(
        409,
        "EMAIL_ALREADY_EXISTS",
        "An account with this email already exists",
      );
    }
    throw error;
  }

  const accessToken = await signAccessToken(
    { id: createdUser.id, email: createdUser.email, role: createdUser.role },
    env,
  );

  return {
    user: createdUser,
    accessToken,
    refreshToken: rawRefreshToken,
    refreshMaxAgeMs,
  };
}

export async function loginUser(
  prisma: AppPrismaClient,
  env: AppEnv,
  logger: Logger,
  input: LoginBody,
  meta: AuthRequestMeta,
): Promise<AuthSessionResult> {
  const email = input.email.trim().toLowerCase();
  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      email: true,
      passwordHash: true,
      fullName: true,
      role: true,
      isActive: true,
      createdAt: true,
    },
  });

  // Always execute Argon2id verification (real or dummy) to prevent account enumeration timing leaks.
  const passwordValid = await verifyPasswordWithDummy(user?.passwordHash, input.password);

  if (!user || !passwordValid) {
    await recordAuditSafe(prisma, logger, {
      actorUserId: user?.id ?? null,
      action: "AUTH_LOGIN_FAILED",
      resourceType: "user",
      resourceId: user?.id ?? null,
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      metadata: { reason: "invalid_credentials" },
    });
    throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  }

  if (!user.isActive) {
    await recordAuditSafe(prisma, logger, {
      actorUserId: user.id,
      action: "AUTH_LOGIN_FAILED",
      resourceType: "user",
      resourceId: user.id,
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      metadata: { reason: "account_inactive" },
    });
    throw new AppError(401, "ACCOUNT_INACTIVE", "Account is inactive");
  }

  const refreshMaxAgeMs = parseDurationMs(env.JWT_REFRESH_TTL);
  const refreshExpiresAt = new Date(Date.now() + refreshMaxAgeMs);
  const familyId = crypto.randomUUID();
  const rawRefreshToken = generateOpaqueRefreshToken();
  const tokenHash = hashRefreshToken(rawRefreshToken);

  await prisma.$transaction(async (tx) => {
    await tx.refreshSession.create({
      data: {
        userId: user.id,
        familyId,
        tokenHash,
        userAgent: meta.userAgent,
        ipAddress: meta.ipAddress,
        expiresAt: refreshExpiresAt,
      },
    });

    await recordAuditEntry(tx, {
      actorUserId: user.id,
      action: "AUTH_LOGIN_SUCCESS",
      resourceType: "user",
      resourceId: user.id,
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      metadata: { familyId },
    });
  });

  const accessToken = await signAccessToken(
    { id: user.id, email: user.email, role: user.role },
    env,
  );

  return {
    user: toUserDto(user),
    accessToken,
    refreshToken: rawRefreshToken,
    refreshMaxAgeMs,
  };
}

type RefreshTransactionOutcome =
  | {
      outcome: "rotated";
      user: { id: string; email: string; role: Role };
      nextRawToken: string;
      refreshMaxAgeMs: number;
    }
  | { outcome: "reuse_detected" }
  | { outcome: "invalid"; code: string; message: string };

export async function refreshAuthSession(
  prisma: AppPrismaClient,
  env: AppEnv,
  rawRefreshToken: string | undefined,
  meta: AuthRequestMeta,
): Promise<RefreshTokenResult> {
  if (!rawRefreshToken || rawRefreshToken.trim().length === 0) {
    throw new AppError(401, "INVALID_REFRESH_TOKEN", "Refresh token cookie is missing");
  }

  const tokenHash = hashRefreshToken(rawRefreshToken);
  const refreshMaxAgeMs = parseDurationMs(env.JWT_REFRESH_TTL);
  const now = new Date();
  const nextRawToken = generateOpaqueRefreshToken();
  const nextTokenHash = hashRefreshToken(nextRawToken);
  const nextExpiresAt = new Date(now.getTime() + refreshMaxAgeMs);

  // Return a discriminated outcome instead of throwing inside $transaction so family
  // reuse revocation and AUTH_REFRESH_REUSE_DETECTED audit logs commit durably.
  const txOutcome: RefreshTransactionOutcome = await prisma.$transaction(async (tx) => {
    const session = await tx.refreshSession.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        userId: true,
        familyId: true,
        expiresAt: true,
        revokedAt: true,
        user: {
          select: {
            id: true,
            email: true,
            role: true,
            isActive: true,
          },
        },
      },
    });

    if (!session) {
      return {
        outcome: "invalid",
        code: "INVALID_REFRESH_TOKEN",
        message: "Invalid or unknown refresh session",
      };
    }

    if (session.revokedAt !== null) {
      await tx.refreshSession.updateMany({
        where: { familyId: session.familyId, revokedAt: null },
        data: { revokedAt: now },
      });
      await recordAuditEntry(tx, {
        actorUserId: session.userId,
        action: "AUTH_REFRESH_REUSE_DETECTED",
        resourceType: "refresh_session",
        resourceId: session.id,
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        metadata: { familyId: session.familyId },
      });
      return { outcome: "reuse_detected" };
    }

    if (session.expiresAt <= now) {
      await tx.refreshSession.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: now },
      });
      return {
        outcome: "invalid",
        code: "REFRESH_EXPIRED",
        message: "Refresh session has expired",
      };
    }

    if (!session.user.isActive) {
      await tx.refreshSession.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: now },
      });
      return {
        outcome: "invalid",
        code: "ACCOUNT_INACTIVE",
        message: "Account is inactive",
      };
    }

    // Atomic conditional revoke guarantees at most one concurrent caller wins rotation.
    const claimed = await tx.refreshSession.updateMany({
      where: {
        id: session.id,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      data: { revokedAt: now },
    });

    if (claimed.count !== 1) {
      await tx.refreshSession.updateMany({
        where: { familyId: session.familyId, revokedAt: null },
        data: { revokedAt: now },
      });
      await recordAuditEntry(tx, {
        actorUserId: session.userId,
        action: "AUTH_REFRESH_REUSE_DETECTED",
        resourceType: "refresh_session",
        resourceId: session.id,
        ipAddress: meta.ipAddress,
        requestId: meta.requestId,
        metadata: { familyId: session.familyId, concurrentConflict: true },
      });
      return { outcome: "reuse_detected" };
    }

    const replacement = await tx.refreshSession.create({
      data: {
        userId: session.userId,
        familyId: session.familyId,
        tokenHash: nextTokenHash,
        userAgent: meta.userAgent,
        ipAddress: meta.ipAddress,
        expiresAt: nextExpiresAt,
      },
      select: { id: true },
    });

    await tx.refreshSession.update({
      where: { id: session.id },
      data: { replacedById: replacement.id },
    });

    await recordAuditEntry(tx, {
      actorUserId: session.userId,
      action: "AUTH_REFRESH_SUCCESS",
      resourceType: "refresh_session",
      resourceId: replacement.id,
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      metadata: { familyId: session.familyId },
    });

    return {
      outcome: "rotated",
      user: {
        id: session.user.id,
        email: session.user.email,
        role: session.user.role,
      },
      nextRawToken,
      refreshMaxAgeMs,
    };
  });

  if (txOutcome.outcome === "reuse_detected") {
    throw new AppError(
      401,
      "REFRESH_REUSE_DETECTED",
      "Refresh session revoked due to token reuse",
    );
  }

  if (txOutcome.outcome === "invalid") {
    throw new AppError(401, txOutcome.code, txOutcome.message);
  }

  const accessToken = await signAccessToken(txOutcome.user, env);
  return {
    accessToken,
    refreshToken: txOutcome.nextRawToken,
    refreshMaxAgeMs: txOutcome.refreshMaxAgeMs,
  };
}

export async function logoutSession(
  prisma: AppPrismaClient,
  logger: Logger,
  rawRefreshToken: string | undefined,
  meta: AuthRequestMeta,
): Promise<void> {
  if (!rawRefreshToken) {
    return;
  }

  const tokenHash = hashRefreshToken(rawRefreshToken);
  const now = new Date();

  const session = await prisma.refreshSession.findUnique({
    where: { tokenHash },
    select: { id: true, userId: true, familyId: true, revokedAt: true },
  });

  if (!session) {
    return;
  }

  await prisma.refreshSession.updateMany({
    where: { id: session.id, revokedAt: null },
    data: { revokedAt: now },
  });

  await recordAuditSafe(prisma, logger, {
    actorUserId: session.userId,
    action: "AUTH_LOGOUT",
    resourceType: "refresh_session",
    resourceId: session.id,
    ipAddress: meta.ipAddress,
    requestId: meta.requestId,
    metadata: { familyId: session.familyId },
  });
}

export async function revokeAllUserSessions(
  prisma: AppPrismaClient,
  userId: string,
  meta: AuthRequestMeta,
): Promise<number> {
  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const updated = await tx.refreshSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });

    await recordAuditEntry(tx, {
      actorUserId: userId,
      action: "AUTH_SESSIONS_REVOKED",
      resourceType: "user",
      resourceId: userId,
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
      metadata: { revokedCount: updated.count },
    });

    return updated.count;
  });
}

export async function getAuthenticatedUserProfile(
  prisma: AppPrismaClient,
  userId: string,
): Promise<UserDto> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      fullName: true,
      role: true,
      isActive: true,
      createdAt: true,
    },
  });

  if (!user || !user.isActive) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  return toUserDto(user);
}
