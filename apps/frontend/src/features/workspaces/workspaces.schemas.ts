import { z } from "zod";
import { judgmentStatusSchema } from "@/features/judgments/judgments.schemas";

export const workspaceDtoSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable(),
  judgmentCount: z.number().int().nonnegative(),
  chatSessionCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type WorkspaceDto = z.infer<typeof workspaceDtoSchema>;

export const workspaceJudgmentItemSchema = z.object({
  id: z.string().uuid(),
  status: judgmentStatusSchema,
  originalFilename: z.string(),
  caseTitle: z.string().nullable(),
  courtName: z.string().nullable(),
  caseNumber: z.string().nullable(),
  neutralCitation: z.string().nullable(),
  judgmentDate: z.string().nullable(),
  pageCount: z.number().int().nullable(),
  addedAt: z.string(),
});

export type WorkspaceJudgmentItem = z.infer<typeof workspaceJudgmentItemSchema>;

export const workspaceListResponseSchema = z.object({
  items: z.array(workspaceDtoSchema),
  total: z.number().int().nonnegative(),
});

export const workspaceDetailResponseSchema = z.object({
  workspace: workspaceDtoSchema,
  judgments: z.array(workspaceJudgmentItemSchema),
});

export const createWorkspaceFormSchema = z.object({
  name: z.string().trim().min(1, "Workspace name is required").max(120),
  description: z.string().trim().max(500),
});

export type CreateWorkspaceFormValues = z.infer<typeof createWorkspaceFormSchema>;
