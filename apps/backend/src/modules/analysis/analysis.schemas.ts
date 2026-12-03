import { z } from "zod";

export const judgmentIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const summarizeBodySchema = z
  .object({
    forceRefresh: z.boolean().optional().default(false),
  })
  .optional()
  .default({ forceRefresh: false });

export const refreshQuerySchema = z.object({
  refresh: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});

export const compareJudgmentsBodySchema = z.object({
  judgmentIds: z
    .array(z.string().uuid())
    .min(2, "Select at least 2 judgments to compare")
    .max(5, "Compare at most 5 judgments at a time"),
  focusQuestion: z.string().trim().max(2000).optional(),
});

export type CompareJudgmentsInput = z.infer<typeof compareJudgmentsBodySchema>;
