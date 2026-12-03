import { z } from "zod";

export const SEARCH_MODES = ["hybrid", "semantic", "keyword"] as const;

export const hybridSearchBodySchema = z.object({
  query: z.string().trim().min(1, "Search query is required").max(1000),
  mode: z.enum(SEARCH_MODES).default("hybrid"),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  workspaceId: z.string().uuid().optional(),
  judgmentIds: z.array(z.string().uuid()).max(50).optional(),
  courtName: z.string().trim().min(1).max(200).optional(),
  year: z.coerce.number().int().min(1947).max(2100).optional(),
  judge: z.string().trim().min(1).max(150).optional(),
  statute: z.string().trim().min(1).max(150).optional(),
});

export type HybridSearchInput = z.infer<typeof hybridSearchBodySchema>;
