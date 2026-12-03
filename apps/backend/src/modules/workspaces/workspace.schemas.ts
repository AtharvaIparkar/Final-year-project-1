import { z } from "zod";

export const workspaceIdParamsSchema = z.object({
  id: z.string().uuid("Workspace ID must be a valid UUID"),
});

export const workspaceJudgmentParamsSchema = z.object({
  id: z.string().uuid("Workspace ID must be a valid UUID"),
  judgmentId: z.string().uuid("Judgment ID must be a valid UUID"),
});

export const createWorkspaceBodySchema = z.object({
  name: z.string().trim().min(1, "Workspace name is required").max(120),
  description: z.string().trim().max(500).nullable().optional(),
});

export const updateWorkspaceBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .refine(
    (value) => value.name !== undefined || value.description !== undefined,
    "At least one workspace field must be updated",
  );

export const attachJudgmentBodySchema = z.object({
  judgmentId: z.string().uuid("Judgment ID must be a valid UUID"),
});

export type CreateWorkspaceInput = z.infer<typeof createWorkspaceBodySchema>;
export type UpdateWorkspaceInput = z.infer<typeof updateWorkspaceBodySchema>;
