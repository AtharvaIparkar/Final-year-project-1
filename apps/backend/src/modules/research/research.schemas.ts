import { z } from "zod";
import { SEARCH_MODES } from "../search/search.schemas.js";

export const chatSessionIdParamsSchema = z.object({
  id: z.string().uuid("Chat session ID must be a valid UUID"),
});

export const askResearchBodySchema = z.object({
  question: z.string().trim().min(1, "Question is required").max(4000),
  workspaceId: z.string().uuid().optional(),
  judgmentIds: z.array(z.string().uuid()).max(50).optional(),
  chatSessionId: z.string().uuid().optional(),
  mode: z.enum(SEARCH_MODES).default("hybrid"),
  topK: z.coerce.number().int().min(1).max(20).default(10),
  courtName: z.string().trim().min(1).max(200).optional(),
  year: z.coerce.number().int().min(1947).max(2100).optional(),
  judge: z.string().trim().min(1).max(150).optional(),
  statute: z.string().trim().min(1).max(150).optional(),
});

export type AskResearchInput = z.infer<typeof askResearchBodySchema>;
