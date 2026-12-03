import { z } from "zod";
import { verificationStatusSchema } from "@/features/research/research.schemas";

export const analysisCitationSchema = z.object({
  chunkId: z.string().nullable().optional(),
  judgmentId: z.string().nullable().optional(),
  quotedText: z.string(),
  claim: z.string().nullable().optional(),
  verified: z.boolean(),
  verificationReason: z.string().nullable().optional(),
  similarityScore: z.number().nullable().optional(),
  pageStart: z.number().int().nullable().optional(),
  pageEnd: z.number().int().nullable().optional(),
  paragraphStart: z.number().int().nullable().optional(),
  paragraphEnd: z.number().int().nullable().optional(),
});

export type AnalysisCitationDto = z.infer<typeof analysisCitationSchema>;

export const structuredSummarySchema = z.object({
  id: z.string().uuid(),
  judgmentId: z.string().uuid(),
  facts: z.string(),
  issues: z.array(z.string()),
  arguments: z.object({
    petitioner: z.array(z.string()),
    respondent: z.array(z.string()),
  }),
  holding: z.string(),
  ratioDecidendi: z.string(),
  citedPrecedents: z.array(z.string()),
  citations: z.array(analysisCitationSchema),
  verificationStatus: verificationStatusSchema,
  provider: z.string(),
  model: z.string(),
  cached: z.boolean(),
  updatedAt: z.string(),
});

export type StructuredSummaryDto = z.infer<typeof structuredSummarySchema>;

export const judgmentSummaryResponseSchema = z.object({
  summary: structuredSummarySchema.nullable(),
});

export const compareJudgmentsResponseSchema = z.object({
  judgments: z.array(
    z.object({
      id: z.string().uuid(),
      caseTitle: z.string(),
      courtName: z.string().nullable(),
      caseNumber: z.string().nullable(),
      neutralCitation: z.string().nullable(),
      judgmentDate: z.string().nullable(),
    }),
  ),
  sharedIssues: z.array(z.string()),
  divergences: z.array(
    z.object({
      topic: z.string(),
      analysis: z.string(),
      judgmentIds: z.array(z.string()),
    }),
  ),
  precedentsCrossCited: z.array(z.string()),
  synthesis: z.string(),
  citations: z.array(analysisCitationSchema),
  verificationStatus: verificationStatusSchema,
  unverifiedClaimsDetected: z.boolean(),
  provider: z.string(),
  model: z.string(),
});

export type CompareJudgmentsResponseDto = z.infer<typeof compareJudgmentsResponseSchema>;

export const legalEntitySchema = z.object({
  id: z.string().uuid(),
  judgmentId: z.string().uuid(),
  chunkId: z.string().uuid().nullable(),
  entityType: z.string(),
  name: z.string(),
  normalizedName: z.string().nullable(),
  contextSnippet: z.string().nullable(),
  pageNumber: z.number().int().nullable(),
  confidence: z.number().nullable(),
  verified: z.boolean(),
});

export type LegalEntityDto = z.infer<typeof legalEntitySchema>;

export const judgmentEntitiesResponseSchema = z.object({
  judgmentId: z.string().uuid(),
  extractedAt: z.string(),
  cached: z.boolean(),
  entities: z.array(legalEntitySchema),
  total: z.number().int().nonnegative(),
});

export const timelineEventSchema = z.object({
  id: z.string().uuid(),
  judgmentId: z.string().uuid(),
  chunkId: z.string().uuid().nullable(),
  eventDate: z.string(),
  sortOrder: z.number().int(),
  title: z.string(),
  description: z.string(),
  sourceQuote: z.string().nullable(),
  pageNumber: z.number().int().nullable(),
  verified: z.boolean(),
});

export type TimelineEventDto = z.infer<typeof timelineEventSchema>;

export const judgmentTimelineResponseSchema = z.object({
  judgmentId: z.string().uuid(),
  extractedAt: z.string(),
  cached: z.boolean(),
  timeline: z.array(timelineEventSchema),
  total: z.number().int().nonnegative(),
});

export const dashboardSummaryResponseSchema = z.object({
  metrics: z.object({
    totalJudgments: z.number().int().nonnegative(),
    completedJudgments: z.number().int().nonnegative(),
    processingJudgments: z.number().int().nonnegative(),
    failedJudgments: z.number().int().nonnegative(),
    workspaces: z.number().int().nonnegative(),
    chatSessions: z.number().int().nonnegative(),
    summariesGenerated: z.number().int().nonnegative(),
    reportsExported: z.number().int().nonnegative(),
  }),
  recentJudgments: z.array(
    z.object({
      id: z.string().uuid(),
      title: z.string(),
      courtName: z.string().nullable(),
      neutralCitation: z.string().nullable(),
      status: z.string(),
      pageCount: z.number().int().nullable(),
      createdAt: z.string(),
    }),
  ),
  recentChats: z.array(
    z.object({
      id: z.string().uuid(),
      title: z.string(),
      workspaceId: z.string().uuid().nullable(),
      messageCount: z.number().int().nonnegative(),
      updatedAt: z.string(),
    }),
  ),
  recentReports: z.array(
    z.object({
      id: z.string().uuid(),
      title: z.string(),
      format: z.string(),
      byteSize: z.number().int().nullable(),
      createdAt: z.string(),
    }),
  ),
});
