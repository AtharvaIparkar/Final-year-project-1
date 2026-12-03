import type { NextFunction, Request, Response } from "express";
import type { Logger } from "pino";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export function notFoundHandler(_req: Request, _res: Response, next: NextFunction): void {
  next(new AppError(404, "NOT_FOUND", "The requested resource was not found"));
}

export function createErrorHandler(logger: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const requestId = req.requestId || "unknown";

    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          requestId,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
      return;
    }

    if (err instanceof SyntaxError && "status" in err && err.status === 400) {
      res.status(400).json({
        error: {
          code: "INVALID_JSON",
          message: "Malformed JSON request body",
          requestId,
        },
      });
      return;
    }

    logger.error({ err, requestId }, "Unhandled backend error");
    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected internal error occurred",
        requestId,
      },
    });
  };
}
