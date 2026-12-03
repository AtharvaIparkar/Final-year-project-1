import type { NextFunction, Request, Response } from "express";
import type { AppEnv } from "../config/env.js";
import type { Role } from "../generated/prisma/client.js";
import type { AppPrismaClient } from "../lib/prisma.js";
import { AppError } from "./error-handler.js";
import { verifyAccessToken } from "../modules/auth/token.service.js";

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }

  const parts = authorizationHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0]?.toLowerCase() !== "bearer" || !parts[1]) {
    return null;
  }
  return parts[1];
}

export function createRequireAuth(prisma: AppPrismaClient, env: AppEnv) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
        return;
      }

      const verified = await verifyAccessToken(token, env);
      const user = await prisma.user.findUnique({
        where: { id: verified.id },
        select: {
          id: true,
          email: true,
          role: true,
          isActive: true,
        },
      });

      if (!user || !user.isActive) {
        next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
        return;
      }

      req.user = {
        id: user.id,
        email: user.email,
        role: user.role,
      };
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function requireRole(...allowedRoles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      next(new AppError(403, "FORBIDDEN", "Insufficient permissions"));
      return;
    }

    next();
  };
}
