import type { NextFunction, Request, Response } from "express";
import type { ZodTypeAny } from "zod";
import { AppError } from "./error-handler.js";

interface ValidationSchemas {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
}

export function validateRequest(schemas: ValidationSchemas) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const fieldErrors: Record<string, unknown> = {};

    if (schemas.body) {
      const parsed = schemas.body.safeParse(req.body);
      if (!parsed.success) {
        fieldErrors["body"] = parsed.error.flatten().fieldErrors;
      } else {
        req.body = parsed.data;
      }
    }

    if (schemas.query) {
      const parsed = schemas.query.safeParse(req.query);
      if (!parsed.success) {
        fieldErrors["query"] = parsed.error.flatten().fieldErrors;
      }
    }

    if (schemas.params) {
      const parsed = schemas.params.safeParse(req.params);
      if (!parsed.success) {
        fieldErrors["params"] = parsed.error.flatten().fieldErrors;
      }
    }

    if (Object.keys(fieldErrors).length > 0) {
      next(new AppError(400, "VALIDATION_ERROR", "Request validation failed", fieldErrors));
      return;
    }

    next();
  };
}
