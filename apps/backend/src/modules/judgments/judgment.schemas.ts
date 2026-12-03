import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { JudgmentStatus } from "../../generated/prisma/client.js";

const PDF_MAGIC_HEADER = Buffer.from("%PDF-", "ascii");

export const ALLOWED_PDF_MIME_TYPES = new Set(["application/pdf", "application/x-pdf"]);

export const judgmentIdParamsSchema = z.object({
  id: z.string().uuid("Judgment ID must be a valid UUID"),
});

export const listJudgmentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.nativeEnum(JudgmentStatus).optional(),
});

export const listJudgmentChunksQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const partiesPatchSchema = z
  .object({
    petitioner: z.string().trim().min(1).max(250).nullable().optional(),
    respondent: z.string().trim().min(1).max(250).nullable().optional(),
  })
  .nullable();

const isoDateStringSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "judgmentDate must be YYYY-MM-DD")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
  }, "judgmentDate must be a valid calendar date");

export const updateJudgmentMetadataBodySchema = z
  .object({
    caseTitle: z.string().trim().min(1).max(400).nullable().optional(),
    courtName: z.string().trim().min(1).max(250).nullable().optional(),
    caseNumber: z.string().trim().min(1).max(200).nullable().optional(),
    judgmentDate: isoDateStringSchema.nullable().optional(),
    neutralCitation: z.string().trim().min(1).max(160).nullable().optional(),
    judges: z.array(z.string().trim().min(1).max(160)).max(25).optional(),
    parties: partiesPatchSchema.optional(),
    statutes: z.array(z.string().trim().min(1).max(250)).max(100).optional(),
  })
  .refine(
    (value) => Object.values(value).some((entry) => entry !== undefined),
    "At least one metadata field must be provided",
  );

export type UpdateJudgmentMetadataInput = z.infer<typeof updateJudgmentMetadataBodySchema>;

export function sanitizeUploadFilename(rawFilename: string | undefined): string {
  const baseName = path.basename((rawFilename ?? "").trim());
  const cleaned = baseName
    .replace(/[\x00-\x1f\x7f"\\/:*?<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);

  if (!cleaned) {
    return "judgment.pdf";
  }
  return cleaned;
}

export function isPdfFilenameAndMimeValid(
  originalname: string | undefined,
  mimetype: string | undefined,
): boolean {
  if (!originalname || path.extname(originalname.trim()).toLowerCase() !== ".pdf") {
    return false;
  }
  const normalizedMime = (mimetype ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_PDF_MIME_TYPES.has(normalizedMime);
}

export async function inspectTempPdfFile(
  filePath: string,
): Promise<{ hasPdfHeader: boolean; sha256Checksum: string; fileSizeBytes: number }> {
  const handle = await fs.promises.open(filePath, "r");
  let sizeBytes = 0;
  const headerBuffer = Buffer.alloc(PDF_MAGIC_HEADER.length);
  let headerBytesRead = 0;

  try {
    const stat = await handle.stat();
    sizeBytes = stat.size;
    if (sizeBytes >= PDF_MAGIC_HEADER.length) {
      const readRes = await handle.read(headerBuffer, 0, PDF_MAGIC_HEADER.length, 0);
      headerBytesRead = readRes.bytesRead;
    }
  } finally {
    await handle.close();
  }

  const hasPdfHeader =
    headerBytesRead === PDF_MAGIC_HEADER.length && headerBuffer.equals(PDF_MAGIC_HEADER);

  if (sizeBytes === 0 || !hasPdfHeader) {
    return {
      hasPdfHeader: false,
      sha256Checksum: "",
      fileSizeBytes: sizeBytes,
    };
  }

  const sha256Checksum = await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => reject(err));
    stream.on("end", () => resolve(hash.digest("hex")));
  });

  return {
    hasPdfHeader: true,
    sha256Checksum,
    fileSizeBytes: sizeBytes,
  };
}
