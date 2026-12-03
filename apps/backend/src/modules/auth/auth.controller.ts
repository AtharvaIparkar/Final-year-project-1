import type { NextFunction, Request, Response } from "express";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { AppPrismaClient } from "../../lib/prisma.js";
import { AppError } from "../../middleware/error-handler.js";
import type { LoginBody, RegisterBody } from "./auth.schemas.js";
import {
  getAuthenticatedUserProfile,
  loginUser,
  logoutSession,
  refreshAuthSession,
  registerUser,
  revokeAllUserSessions,
  type AuthRequestMeta,
} from "./auth.service.js";
import {
  REFRESH_COOKIE_NAME,
  buildClearRefreshCookieOptions,
  buildRefreshCookieOptions,
} from "./token.service.js";

export interface AuthControllerDeps {
  prisma: AppPrismaClient;
  env: AppEnv;
  logger: Logger;
}

function extractRequestMeta(req: Request): AuthRequestMeta {
  const userAgentHeader = req.get("user-agent");
  return {
    ipAddress: req.ip || null,
    userAgent: userAgentHeader ? userAgentHeader.slice(0, 512) : null,
    requestId: req.requestId || "unknown",
  };
}

function readRefreshCookie(req: Request): string | undefined {
  const cookies = req.cookies as Record<string, unknown> | undefined;
  const raw = cookies?.[REFRESH_COOKIE_NAME];
  return typeof raw === "string" ? raw : undefined;
}

export function createAuthController({ prisma, env, logger }: AuthControllerDeps) {
  return {
    register: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const result = await registerUser(
          prisma,
          env,
          req.body as RegisterBody,
          extractRequestMeta(req),
        );
        res.cookie(
          REFRESH_COOKIE_NAME,
          result.refreshToken,
          buildRefreshCookieOptions(env, result.refreshMaxAgeMs),
        );
        res.status(201).json({
          user: result.user,
          accessToken: result.accessToken,
        });
      } catch (error) {
        next(error);
      }
    },

    login: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const result = await loginUser(
          prisma,
          env,
          logger,
          req.body as LoginBody,
          extractRequestMeta(req),
        );
        res.cookie(
          REFRESH_COOKIE_NAME,
          result.refreshToken,
          buildRefreshCookieOptions(env, result.refreshMaxAgeMs),
        );
        res.status(200).json({
          user: result.user,
          accessToken: result.accessToken,
        });
      } catch (error) {
        next(error);
      }
    },

    refresh: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const result = await refreshAuthSession(
          prisma,
          env,
          readRefreshCookie(req),
          extractRequestMeta(req),
        );
        res.cookie(
          REFRESH_COOKIE_NAME,
          result.refreshToken,
          buildRefreshCookieOptions(env, result.refreshMaxAgeMs),
        );
        res.status(200).json({
          accessToken: result.accessToken,
        });
      } catch (error) {
        res.clearCookie(REFRESH_COOKIE_NAME, buildClearRefreshCookieOptions(env));
        next(error);
      }
    },

    logout: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        await logoutSession(prisma, logger, readRefreshCookie(req), extractRequestMeta(req));
        res.clearCookie(REFRESH_COOKIE_NAME, buildClearRefreshCookieOptions(env));
        res.status(200).json({ loggedOut: true });
      } catch (error) {
        next(error);
      }
    },

    me: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const user = await getAuthenticatedUserProfile(prisma, req.user.id);
        res.status(200).json({ user });
      } catch (error) {
        next(error);
      }
    },

    revokeSessions: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const revokedCount = await revokeAllUserSessions(
          prisma,
          req.user.id,
          extractRequestMeta(req),
        );
        res.clearCookie(REFRESH_COOKIE_NAME, buildClearRefreshCookieOptions(env));
        res.status(200).json({ revokedCount });
      } catch (error) {
        next(error);
      }
    },

    adminCheck: (_req: Request, res: Response): void => {
      res.status(200).json({ ok: true, role: "ADMIN" });
    },
  };
}
