import type { Logger } from "pino";
import type { Prisma } from "../../generated/prisma/client.js";
import type { AppPrismaClient } from "../../lib/prisma.js";

export type AuditDbClient = Pick<AppPrismaClient, "auditLog">;

export interface AuditEntryInput {
  actorUserId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  ipAddress?: string | null;
  requestId?: string | null;
  metadata?: Record<string, unknown>;
}

const REDACTED_KEYS = new Set([
  "password",
  "passwordHash",
  "token",
  "accessToken",
  "refreshToken",
  "cookie",
  "secret",
  "apiKey",
]);

function sanitizeMetadata(
  metadata: Record<string, unknown> | undefined,
): Prisma.InputJsonValue | undefined {
  if (!metadata) {
    return undefined;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!REDACTED_KEYS.has(key)) {
      sanitized[key] = value;
    }
  }
  return sanitized as Prisma.InputJsonValue;
}

export async function recordAuditEntry(
  db: AuditDbClient,
  entry: AuditEntryInput,
): Promise<void> {
  const sanitizedMetadata = sanitizeMetadata(entry.metadata);

  await db.auditLog.create({
    data: {
      actorUserId: entry.actorUserId ?? null,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId ?? null,
      ipAddress: entry.ipAddress ?? null,
      requestId: entry.requestId ?? null,
      ...(sanitizedMetadata !== undefined ? { metadataJson: sanitizedMetadata } : {}),
    },
  });
}

export async function recordAuditSafe(
  db: AuditDbClient,
  logger: Logger,
  entry: AuditEntryInput,
): Promise<void> {
  try {
    await recordAuditEntry(db, entry);
  } catch (error) {
    const errorName = error instanceof Error ? error.name : "UnknownError";
    logger.warn(
      { action: entry.action, resourceType: entry.resourceType, errorName },
      "Failed to persist audit log entry",
    );
  }
}
