import { z } from "zod";

export const MAX_UPLOAD_MB_DEFAULT = 50;

export const JUDGMENT_STATUS_VALUES = [
  "UPLOADING",
  "QUEUED",
  "PROCESSING",
  "EXTRACTING",
  "OCR_PROCESSING",
  "CHUNKING",
  "EMBEDDING",
  "COMPLETED",
  "FAILED",
] as const;

export const judgmentStatusSchema = z.enum(JUDGMENT_STATUS_VALUES);
export type JudgmentStatus = z.infer<typeof judgmentStatusSchema>;

export const ACTIVE_JUDGMENT_STATUSES = new Set<JudgmentStatus>([
  "UPLOADING",
  "QUEUED",
  "PROCESSING",
  "EXTRACTING",
  "OCR_PROCESSING",
  "CHUNKING",
  "EMBEDDING",
]);

export function isJudgmentStatusActive(status: JudgmentStatus): boolean {
  return ACTIVE_JUDGMENT_STATUSES.has(status);
}

const partiesSchema = z
  .object({
    petitioner: z.string().nullable().optional(),
    respondent: z.string().nullable().optional(),
  })
  .nullable();

const confidenceEntrySchema = z.object({
  confidence: z.number().optional(),
  source: z.string().optional(),
});

export const judgmentDtoSchema = z.object({
  id: z.string().uuid(),
  visibility: z.string(),
  status: judgmentStatusSchema,
  originalFilename: z.string(),
  mimeType: z.string(),
  fileSizeBytes: z.number().int().nonnegative(),
  sha256Checksum: z.string(),
  pageCount: z.number().int().positive().nullable(),
  caseTitle: z.string().nullable(),
  courtName: z.string().nullable(),
  caseNumber: z.string().nullable(),
  judgmentDate: z.string().nullable(),
  neutralCitation: z.string().nullable(),
  judges: z.array(z.string()).nullable().optional(),
  parties: partiesSchema.optional(),
  statutes: z.array(z.string()).nullable().optional(),
  metadataConfidence: z.record(confidenceEntrySchema).nullable().optional(),
  embeddingProvider: z.string().nullable(),
  embeddingModel: z.string().nullable(),
  embeddingModelVersion: z.string().nullable(),
  embeddingDimensions: z.number().int().positive().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type JudgmentDto = z.infer<typeof judgmentDtoSchema>;

export const ingestionJobDtoSchema = z.object({
  id: z.string().uuid(),
  judgmentId: z.string().uuid(),
  stage: z.string(),
  status: judgmentStatusSchema,
  progressPercent: z.number().int().min(0).max(100),
  attemptCount: z.number().int().nonnegative(),
  requestId: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type IngestionJobDto = z.infer<typeof ingestionJobDtoSchema>;

export const extractionPageStatSchema = z.object({
  pageNumber: z.number().int().positive(),
  method: z.enum(["native", "ocr", "skipped_low_text"]),
  ocrProvider: z.string().nullable(),
  charCount: z.number().int().nonnegative(),
  confidence: z.number().nullable().optional(),
});

export const extractionSummarySchema = z
  .object({
    pageCount: z.number().int().nonnegative(),
    nativePageCount: z.number().int().nonnegative(),
    ocrPageCount: z.number().int().nonnegative(),
    skippedPageCount: z.number().int().nonnegative(),
    pages: z.array(extractionPageStatSchema).optional(),
  })
  .nullable();

export type ExtractionSummaryDto = z.infer<typeof extractionSummarySchema>;

export const judgmentListResponseSchema = z.object({
  items: z.array(judgmentDtoSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
});

export type JudgmentListResponse = z.infer<typeof judgmentListResponseSchema>;

export const judgmentDetailResponseSchema = z.object({
  judgment: judgmentDtoSchema,
  latestJob: ingestionJobDtoSchema.nullable(),
  chunkCount: z.number().int().nonnegative(),
  extractionSummary: extractionSummarySchema.optional().default(null),
});

export type JudgmentDetailResponse = z.infer<typeof judgmentDetailResponseSchema>;

export const judgmentStatusResponseSchema = z.object({
  judgmentId: z.string().uuid(),
  status: judgmentStatusSchema,
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  updatedAt: z.string(),
  latestJob: ingestionJobDtoSchema.nullable(),
});

export const uploadJudgmentResponseSchema = z.object({
  judgment: judgmentDtoSchema,
  job: ingestionJobDtoSchema,
});

export const updateJudgmentMetadataResponseSchema = z.object({
  judgment: judgmentDtoSchema,
});

export const deleteJudgmentResponseSchema = z.object({
  deleted: z.literal(true),
  judgmentId: z.string().uuid(),
});

const isoDateOptionalSchema = z
  .string()
  .trim()
  .refine(
    (value) => {
      if (value === "") {
        return true;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
      }
      const parsed = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
    },
    { message: "Date must be YYYY-MM-DD" },
  );

export const judgmentMetadataFormSchema = z.object({
  caseTitle: z.string().trim().max(400),
  courtName: z.string().trim().max(250),
  caseNumber: z.string().trim().max(200),
  judgmentDate: isoDateOptionalSchema,
  neutralCitation: z.string().trim().max(160),
  petitioner: z.string().trim().max(250),
  respondent: z.string().trim().max(250),
  judgesText: z.string().trim().max(1200),
  statutesText: z.string().trim().max(2500),
});

export type JudgmentMetadataFormValues = z.infer<typeof judgmentMetadataFormSchema>;

export function toMetadataPatchPayload(values: JudgmentMetadataFormValues): Record<string, unknown> {
  const splitCommaList = (raw: string) =>
    raw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

  const petitioner = values.petitioner.trim() || null;
  const respondent = values.respondent.trim() || null;

  return {
    caseTitle: values.caseTitle.trim() || null,
    courtName: values.courtName.trim() || null,
    caseNumber: values.caseNumber.trim() || null,
    judgmentDate: values.judgmentDate.trim() || null,
    neutralCitation: values.neutralCitation.trim() || null,
    judges: splitCommaList(values.judgesText),
    parties: petitioner || respondent ? { petitioner, respondent } : null,
    statutes: splitCommaList(values.statutesText),
  };
}

export function validatePdfFileSelection(
  file: File,
  maxUploadMb = MAX_UPLOAD_MB_DEFAULT,
): string | null {
  const lowerName = file.name.trim().toLowerCase();
  if (!lowerName.endsWith(".pdf")) {
    return "Only .pdf files are supported for judgment ingestion.";
  }
  const normalizedMime = file.type.trim().toLowerCase();
  if (
    normalizedMime &&
    normalizedMime !== "application/pdf" &&
    normalizedMime !== "application/x-pdf"
  ) {
    return "Invalid file MIME type. Select a valid PDF document.";
  }
  if (file.size <= 0) {
    return "The selected PDF file is empty.";
  }
  const maxBytes = maxUploadMb * 1024 * 1024;
  if (file.size > maxBytes) {
    return `PDF exceeds the maximum size limit of ${maxUploadMb} MB.`;
  }
  return null;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
