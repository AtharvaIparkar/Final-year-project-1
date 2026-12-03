import fs from "node:fs";
import { Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import type { Logger } from "pino";
import { z } from "zod";
import { AppError } from "../../middleware/error-handler.js";

const uuidSchema = z.string().uuid();

export interface JudgmentObjectStream {
  stream: Readable;
  contentLength?: number;
  contentType?: string;
}

export interface JudgmentStorage {
  buildObjectKey(userId: string, judgmentId: string): string;
  assertOwnedObjectKey(objectKey: string, userId: string, judgmentId: string): void;
  uploadPdfFromFile(filePath: string, objectKey: string): Promise<void>;
  getObjectStream(objectKey: string): Promise<JudgmentObjectStream>;
  deleteObjectBestEffort(
    objectKey: string,
  ): Promise<{ deleted: true; alreadyMissing: boolean }>;
}

function isS3NotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const record = error as {
    name?: unknown;
    Code?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  if (record.$metadata?.httpStatusCode === 404) {
    return true;
  }
  return (
    record.name === "NoSuchKey" ||
    record.name === "NotFound" ||
    record.Code === "NoSuchKey" ||
    record.code === "NoSuchKey"
  );
}

export function buildJudgmentObjectKey(userId: string, judgmentId: string): string {
  const safeUser = uuidSchema.safeParse(userId);
  const safeJudgment = uuidSchema.safeParse(judgmentId);
  if (!safeUser.success || !safeJudgment.success) {
    throw new AppError(400, "INVALID_OBJECT_KEY", "Invalid judgment storage identifiers");
  }
  return `users/${safeUser.data}/judgments/${safeJudgment.data}.pdf`;
}

export function createJudgmentStorage({
  s3,
  bucket,
  logger,
}: {
  s3: S3Client;
  bucket: string;
  logger: Logger;
}): JudgmentStorage {
  return {
    buildObjectKey: buildJudgmentObjectKey,

    assertOwnedObjectKey(objectKey: string, userId: string, judgmentId: string) {
      const expected = buildJudgmentObjectKey(userId, judgmentId);
      if (objectKey !== expected || objectKey.includes("..")) {
        throw new AppError(403, "FORBIDDEN", "Invalid storage object scope");
      }
    },

    async uploadPdfFromFile(filePath: string, objectKey: string) {
      const stream = fs.createReadStream(filePath);
      try {
        await s3.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: objectKey,
            Body: stream,
            ContentType: "application/pdf",
          }),
        );
      } catch (error) {
        logger.error(
          { errorName: error instanceof Error ? error.name : "UnknownError" },
          "Failed to upload judgment PDF to S3 storage",
        );
        throw new AppError(
          503,
          "STORAGE_UNAVAILABLE",
          "Document storage service is temporarily unavailable",
        );
      } finally {
        stream.destroy();
      }
    },

    async getObjectStream(objectKey: string) {
      try {
        const result = await s3.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: objectKey,
          }),
        );

        if (!result.Body) {
          throw new AppError(404, "JUDGMENT_FILE_NOT_FOUND", "Judgment file was not found");
        }

        const stream =
          result.Body instanceof Readable
            ? result.Body
            : Readable.fromWeb(result.Body.transformToWebStream() as never);

        return {
          stream,
          ...(result.ContentLength !== undefined ? { contentLength: result.ContentLength } : {}),
          ...(result.ContentType !== undefined ? { contentType: result.ContentType } : {}),
        };
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        if (isS3NotFoundError(error)) {
          throw new AppError(404, "JUDGMENT_FILE_NOT_FOUND", "Judgment file was not found");
        }
        logger.error(
          { errorName: error instanceof Error ? error.name : "UnknownError" },
          "Failed to stream judgment PDF from S3 storage",
        );
        throw new AppError(
          503,
          "STORAGE_UNAVAILABLE",
          "Document storage service is temporarily unavailable",
        );
      }
    },

    async deleteObjectBestEffort(objectKey: string) {
      try {
        await s3.send(
          new DeleteObjectCommand({
            Bucket: bucket,
            Key: objectKey,
          }),
        );
        return { deleted: true, alreadyMissing: false };
      } catch (error) {
        if (isS3NotFoundError(error)) {
          return { deleted: true, alreadyMissing: true };
        }
        logger.warn(
          { errorName: error instanceof Error ? error.name : "UnknownError" },
          "Best-effort S3 object deletion failed; deferring to cleanup recovery",
        );
        throw error;
      }
    },
  };
}
