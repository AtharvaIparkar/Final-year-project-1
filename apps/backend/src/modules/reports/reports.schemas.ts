import { z } from "zod";

export const reportIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const exportReportBodySchema = z
  .object({
    title: z.string().trim().min(2, "Report title must be at least 2 characters").max(200),
    format: z.enum(["PDF", "MARKDOWN"]),
    workspaceId: z.string().uuid().optional(),
    judgmentIds: z.array(z.string().uuid()).max(5).optional(),
    summaryJudgmentId: z.string().uuid().optional(),
    chatSessionId: z.string().uuid().optional(),
    customNotes: z.string().trim().max(15000).optional(),
    includeCitations: z.boolean().optional().default(true),
  })
  .refine(
    (val) =>
      Boolean(
        val.workspaceId ||
          (val.judgmentIds && val.judgmentIds.length > 0) ||
          val.summaryJudgmentId ||
          val.chatSessionId ||
          (val.customNotes && val.customNotes.trim().length > 0),
      ),
    {
      message: "Provide at least one workspace, judgment, summary, chat session, or custom notes to export",
    },
  );

export type ExportReportInput = z.infer<typeof exportReportBodySchema>;
