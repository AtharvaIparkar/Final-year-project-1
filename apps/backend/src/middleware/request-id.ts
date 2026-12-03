import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";

const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

export function resolveRequestId(raw: string | undefined): string {
  if (raw && VALID_REQUEST_ID.test(raw)) {
    return raw;
  }
  return crypto.randomUUID();
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header("x-request-id");
  const requestId = resolveRequestId(incoming);
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  next();
}
