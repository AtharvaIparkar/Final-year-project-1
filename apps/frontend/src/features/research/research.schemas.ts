import { z } from "zod";

export const verificationStatusSchema = z.enum([
  "VERIFIED",
  "PARTIAL",
  "UNVERIFIED",
  "NO_CITATIONS",
]);
export type VerificationStatus = z.infer<typeof verificationStatusSchema>;

export const searchPassageHitSchema = z.object({
  chunkId: z.string().uuid(),
  judgmentId: z.string().uuid(),
  chunkIndex: z.number().int().nonnegative(),
  content: z.string(),
  sectionLabel: z.string().nullable(),
  pageStart: z.number().int().positive(),
  pageEnd: z.number().int().positive(),
  paragraphStart: z.number().int().nullable(),
  paragraphEnd: z.number().int().nullable(),
  caseTitle: z.string().nullable(),
  courtName: z.string().nullable(),
  caseNumber: z.string().nullable(),
  neutralCitation: z.string().nullable(),
  judgmentDate: z.string().nullable().optional(),
  vectorRank: z.number().int().nullable().optional(),
  ftsRank: z.number().int().nullable().optional(),
  cosineSimilarity: z.number().nullable().optional(),
  lexicalScore: z.number().nullable().optional(),
  rrfScore: z.number().optional(),
});

export type SearchPassageHitDto = z.infer<typeof searchPassageHitSchema>;

export const messageCitationSchema = z.object({
  id: z.string().uuid().optional(),
  chunkId: z.string().uuid().nullable(),
  judgmentId: z.string().uuid().nullable(),
  citedChunkRef: z.string(),
  quotedText: z.string(),
  claim: z.string().nullable(),
  verified: z.boolean(),
  verificationReason: z.string().nullable(),
  similarityScore: z.number().nullable(),
  pageStart: z.number().int().nullable(),
  pageEnd: z.number().int().nullable(),
  paragraphStart: z.number().int().nullable(),
  paragraphEnd: z.number().int().nullable(),
});

export type MessageCitationDto = z.infer<typeof messageCitationSchema>;

export const chatMessageSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  role: z.enum(["USER", "ASSISTANT", "SYSTEM"]),
  content: z.string(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  verificationStatus: verificationStatusSchema.nullable(),
  citations: z.array(messageCitationSchema),
  createdAt: z.string(),
});

export type ChatMessageDto = z.infer<typeof chatMessageSchema>;

export const chatSessionSchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid().nullable(),
  title: z.string(),
  messageCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const hybridSearchResponseSchema = z.object({
  items: z.array(searchPassageHitSchema),
  total: z.number().int().nonnegative(),
  mode: z.enum(["hybrid", "semantic", "keyword"]),
  rrfK: z.number().int(),
});

export const askResearchResponseSchema = z.object({
  sessionId: z.string().uuid(),
  messageId: z.string().uuid(),
  answer: z.string(),
  citations: z.array(messageCitationSchema),
  verificationStatus: verificationStatusSchema,
  unverifiedClaimsDetected: z.boolean(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  retrievedChunks: z.array(searchPassageHitSchema),
});

export const chatSessionListResponseSchema = z.object({
  items: z.array(chatSessionSchema),
  total: z.number().int().nonnegative(),
});

export const chatSessionDetailResponseSchema = z.object({
  session: chatSessionSchema,
  messages: z.array(chatMessageSchema),
  citedPassages: z.array(searchPassageHitSchema),
});

export const judgmentChunksResponseSchema = z.object({
  judgmentId: z.string().uuid(),
  caseTitle: z.string().nullable(),
  items: z.array(
    z.object({
      id: z.string().uuid(),
      judgmentId: z.string().uuid(),
      chunkIndex: z.number().int().nonnegative(),
      content: z.string(),
      sectionLabel: z.string().nullable(),
      paragraphStart: z.number().int().nullable(),
      paragraphEnd: z.number().int().nullable(),
      pageStart: z.number().int().positive(),
      pageEnd: z.number().int().positive(),
    }),
  ),
  total: z.number().int().nonnegative(),
});
