import { z } from "zod";
import { JudgmentStatus } from "../../generated/prisma/client.js";

export const adminUserIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const adminJobIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const listAdminUsersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().max(120).optional(),
  role: z.enum(["USER", "ADMIN"]).optional(),
});

export const updateAdminUserBodySchema = z
  .object({
    role: z.enum(["USER", "ADMIN"]).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((val) => val.role !== undefined || val.isActive !== undefined, {
    message: "Provide role or isActive to update",
  });

export const listAdminJobsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  status: z.nativeEnum(JudgmentStatus).optional(),
});

export const listAdminAuditLogsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  action: z.string().trim().max(120).optional(),
  actorUserId: z.string().uuid().optional(),
});
