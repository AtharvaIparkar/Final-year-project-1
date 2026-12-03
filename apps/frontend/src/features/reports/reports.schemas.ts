import { z } from "zod";

export const researchReportSchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid().nullable(),
  title: z.string(),
  format: z.string(),
  byteSize: z.number().int().nullable(),
  checksumSha256: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ResearchReportDto = z.infer<typeof researchReportSchema>;

export const reportListResponseSchema = z.object({
  items: z.array(researchReportSchema),
  total: z.number().int().nonnegative(),
});

export const exportReportResponseSchema = z.object({
  report: researchReportSchema,
  contentMarkdown: z.string().optional(),
});
