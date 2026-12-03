import crypto from "node:crypto";
import type { CookieOptions } from "express";
import { SignJWT, jwtVerify } from "jose";
import type { AppEnv } from "../../config/env.js";
import type { Role } from "../../generated/prisma/client.js";
import { AppError } from "../../middleware/error-handler.js";
import type { AuthenticatedUser } from "../../types/express.js";

export const REFRESH_COOKIE_NAME = "lra_refresh_token";
export const REFRESH_COOKIE_PATH = "/api/v1/auth";

const DURATION_MULTIPLIERS_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function parseDurationMs(ttl: string): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(ttl.trim());
  if (!match) {
    throw new Error(`Unsupported TTL duration format: ${ttl}`);
  }
  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier = unit ? DURATION_MULTIPLIERS_MS[unit] : undefined;
  if (!Number.isFinite(amount) || amount <= 0 || !multiplier) {
    throw new Error(`Invalid TTL duration value: ${ttl}`);
  }
  return amount * multiplier;
}

function getAccessSigningKey(env: AppEnv): Uint8Array {
  return new TextEncoder().encode(env.JWT_ACCESS_SECRET);
}

export async function signAccessToken(
  user: AuthenticatedUser,
  env: AppEnv,
): Promise<string> {
  return new SignJWT({
    email: user.email,
    role: user.role,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(user.id)
    .setIssuer(env.JWT_ISSUER)
    .setAudience(env.JWT_AUDIENCE)
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime(env.JWT_ACCESS_TTL)
    .sign(getAccessSigningKey(env));
}

export async function verifyAccessToken(
  token: string,
  env: AppEnv,
): Promise<AuthenticatedUser> {
  try {
    const { payload } = await jwtVerify(token, getAccessSigningKey(env), {
      algorithms: ["HS256"],
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
      requiredClaims: ["sub", "email", "role", "exp", "iss", "aud"],
    });

    const sub = payload.sub;
    const email = payload["email"];
    const role = payload["role"];

    if (
      typeof sub !== "string" ||
      sub.length === 0 ||
      typeof email !== "string" ||
      email.length === 0 ||
      (role !== "USER" && role !== "ADMIN")
    ) {
      throw new AppError(401, "INVALID_TOKEN", "Invalid authentication token claims");
    }

    return {
      id: sub,
      email,
      role: role as Role,
    };
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(401, "INVALID_TOKEN", "Invalid or expired authentication token");
  }
}

export function generateOpaqueRefreshToken(): string {
  return crypto.randomBytes(48).toString("base64url");
}

export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export function isSecureRefreshCookie(env: AppEnv): boolean {
  return env.NODE_ENV === "production" || env.COOKIE_SECURE;
}

export function buildRefreshCookieOptions(env: AppEnv, maxAgeMs: number): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRefreshCookie(env),
    path: REFRESH_COOKIE_PATH,
    maxAge: maxAgeMs,
  };
}

export function buildClearRefreshCookieOptions(env: AppEnv): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRefreshCookie(env),
    path: REFRESH_COOKIE_PATH,
  };
}
