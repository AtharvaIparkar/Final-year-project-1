import type { NextFunction, Request, Response } from "express";
import { AppError } from "../../middleware/error-handler.js";
import {
  listJudgmentChunksQuerySchema,
  listJudgmentsQuerySchema,
  type UpdateJudgmentMetadataInput,
} from "./judgment.schemas.js";
import type { createJudgmentService } from "./judgment.service.js";

type JudgmentService = ReturnType<typeof createJudgmentService>;

export function createJudgmentController(service: JudgmentService) {
  return {
    upload: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        if (!req.file) {
          next(new AppError(400, "FILE_REQUIRED", "A PDF file field named 'file' is required"));
          return;
        }

        const result = await service.uploadJudgment({
          userId: req.user.id,
          file: req.file,
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });

        res.status(202).json(result);
      } catch (error) {
        next(error);
      }
    },

    list: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }

        const parsedQuery = listJudgmentsQuerySchema.parse(req.query);
        const result = await service.listJudgments({
          userId: req.user.id,
          page: parsedQuery.page,
          limit: parsedQuery.limit,
          ...(parsedQuery.status ? { status: parsedQuery.status } : {}),
        });

        res.status(200).json(result);
      } catch (error) {
        next(error);
      }
    },

    detail: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const judgmentId = String(req.params["id"]);
        const result = await service.getJudgmentDetail({
          userId: req.user.id,
          judgmentId,
        });
        res.status(200).json(result);
      } catch (error) {
        next(error);
      }
    },

    status: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const judgmentId = String(req.params["id"]);
        const result = await service.getJudgmentStatus({
          userId: req.user.id,
          judgmentId,
        });
        res.status(200).json(result);
      } catch (error) {
        next(error);
      }
    },

    updateMetadata: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const judgmentId = String(req.params["id"]);
        const result = await service.updateJudgmentMetadata({
          userId: req.user.id,
          judgmentId,
          input: req.body as UpdateJudgmentMetadataInput,
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });
        res.status(200).json(result);
      } catch (error) {
        next(error);
      }
    },

    streamFile: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const judgmentId = String(req.params["id"]);
        const { originalFilename, objectStream } = await service.getJudgmentFile({
          userId: req.user.id,
          judgmentId,
        });

        const safeHeaderFilename = originalFilename.replace(/[^\x20-\x7e]|["\\;\r\n]/g, "_");
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `inline; filename="${safeHeaderFilename}"`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, no-store");
        if (objectStream.contentLength !== undefined) {
          res.setHeader("Content-Length", String(objectStream.contentLength));
        }

        objectStream.stream.on("error", (streamErr) => {
          if (!res.headersSent) {
            next(streamErr);
          } else {
            res.destroy(streamErr);
          }
        });
        objectStream.stream.pipe(res);
      } catch (error) {
        next(error);
      }
    },

    retry: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const judgmentId = String(req.params["id"]);
        const result = await service.retryJudgment({
          userId: req.user.id,
          judgmentId,
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });
        res.status(202).json(result);
      } catch (error) {
        next(error);
      }
    },

    remove: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const judgmentId = String(req.params["id"]);
        const result = await service.deleteJudgment({
          userId: req.user.id,
          judgmentId,
          requestId: req.requestId || "unknown",
          ipAddress: req.ip ?? null,
        });
        res.status(200).json(result);
      } catch (error) {
        next(error);
      }
    },

    listChunks: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        if (!req.user) {
          next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
          return;
        }
        const judgmentId = String(req.params["id"]);
        const parsedQuery = listJudgmentChunksQuerySchema.parse(req.query);
        const result = await service.listJudgmentChunks({
          userId: req.user.id,
          judgmentId,
          page: parsedQuery.page,
          limit: parsedQuery.limit,
        });
        res.status(200).json(result);
      } catch (error) {
        next(error);
      }
    },
  };
}
