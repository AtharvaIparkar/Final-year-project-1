import { z } from "zod";
import { judgmentStatusSchema } from "@/features/judgments/judgments.schemas";

export const adminUserSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  fullName: z.string(),
  role: z.enum(["USER", "ADMIN"]),
  isActive: z.boolean(),
  judgmentCount: z.number().int().nonnegative().optional(),
  workspaceCount: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type AdminUserDto = z.infer<typeof adminUserSchema>;

export const adminUsersListResponseSchema = z.object({
  items: z.array(adminUserSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
});

export const adminUpdateUserResponseSchema = z.object({
  user: adminUserSchema,
});

export const adminJobSchema = z.object({
  id: z.string().uuid(),
  judgmentId: z.string().uuid(),
  userId: z.string().uuid(),
  userEmail: z.string(),
  judgmentTitle: z.string(),
  judgmentStatus: judgmentStatusSchema,
  stage: z.string(),
  status: judgmentStatusSchema,
  progressPercent: z.number().int().min(0).max(100),
  attemptCount: z.number().int().nonnegative(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type AdminJobDto = z.infer<typeof adminJobSchema>;

export const adminJobsListResponseSchema = z.object({
  items: z.array(adminJobSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
});

export const adminRetryJobResponseSchema = z.object({
  job: z.object({
    id: z.string().uuid(),
    judgmentId: z.string().uuid(),
    status: judgmentStatusSchema,
    stage: z.string(),
    attemptCount: z.number().int().nonnegative(),
  }),
});

export const adminAuditLogSchema = z.object({
  id: z.string().uuid(),
  actorUserId: z.string().uuid().nullable(),
  actorEmail: z.string().nullable(),
  actorRole: z.string().nullable(),
  action: z.string(),
  resourceType: z.string(),
  resourceId: z.string().nullable(),
  ipAddress: z.string().nullable(),
  requestId: z.string().nullable(),
  metadata: z.unknown().optional(),
  createdAt: z.string(),
});

export type AdminAuditLogDto = z.infer<typeof adminAuditLogSchema>;

export const adminAuditLogsListResponseSchema = z.object({
  items: z.array(adminAuditLogSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
});

export const adminProvidersHealthResponseSchema = z.object({
  status: z.enum(["healthy", "degraded"]),
  checkedAt: z.string(),
  services: z.object({
    postgres: z.enum(["ok", "error"]),
    redis: z.enum(["ok", "error"]),
    storage: z.enum(["ok", "error"]),
    aiService: z.enum(["ok", "error"]),
  }),
  embeddingConfig: z
    .object({
      provider: z.string(),
      modelName: z.string(),
      modelVersion: z.string(),
      dimensions: z.number().int(),
      updatedAt: z.string(),
    })
    .nullable(),
  aiServiceDetails: z.record(z.unknown()).nullable().optional(),
});

export type AdminProvidersHealthDto = z.infer<typeof adminProvidersHealthResponseSchema>;
