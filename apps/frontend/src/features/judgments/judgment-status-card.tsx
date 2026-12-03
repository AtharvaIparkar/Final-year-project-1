import { useState } from "react";
import { AlertCircle, Eye, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiError } from "@/lib/api-client";
import {
  fetchAuthorizedJudgmentPdfBlob,
  useDeleteJudgmentMutation,
  useRetryJudgmentMutation,
} from "@/features/judgments/judgments.api";
import {
  formatFileSize,
  type ExtractionSummaryDto,
  type IngestionJobDto,
  type JudgmentDto,
} from "@/features/judgments/judgments.schemas";
import { JudgmentStatusBadge } from "@/features/judgments/judgment-status-badge";

export interface JudgmentStatusCardProps {
  judgment: JudgmentDto;
  latestJob: IngestionJobDto | null;
  chunkCount: number;
  extractionSummary: ExtractionSummaryDto;
}

export function JudgmentStatusCard({
  judgment,
  latestJob,
  chunkCount,
  extractionSummary,
}: JudgmentStatusCardProps) {
  const navigate = useNavigate();
  const retryMutation = useRetryJudgmentMutation(judgment.id);
  const deleteMutation = useDeleteJudgmentMutation();

  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [isLoadingPdf, setIsLoadingPdf] = useState(false);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);

  const handleRetry = async () => {
    setActionError(null);
    try {
      await retryMutation.mutateAsync();
      toast.success("Judgment queued for re-ingestion.");
    } catch (error) {
      setActionError(
        error instanceof ApiError ? error.message : "Failed to retry ingestion job.",
      );
    }
  };

  const handleViewPdf = async () => {
    setActionError(null);
    setIsLoadingPdf(true);
    try {
      const blob = await fetchAuthorizedJudgmentPdfBlob(judgment.id);
      if (pdfPreviewUrl) {
        URL.revokeObjectURL(pdfPreviewUrl);
      }
      const nextUrl = URL.createObjectURL(blob);
      setPdfPreviewUrl(nextUrl);
    } catch (error) {
      setActionError(
        error instanceof ApiError ? error.message : "Failed to stream PDF document.",
      );
    } finally {
      setIsLoadingPdf(false);
    }
  };

  const handleClosePdfPreview = () => {
    if (pdfPreviewUrl) {
      URL.revokeObjectURL(pdfPreviewUrl);
      setPdfPreviewUrl(null);
    }
  };

  const handleConfirmDelete = async () => {
    setActionError(null);
    try {
      await deleteMutation.mutateAsync(judgment.id);
      if (pdfPreviewUrl) {
        URL.revokeObjectURL(pdfPreviewUrl);
      }
      toast.success("Judgment deleted.");
      navigate("/judgments", { replace: true });
    } catch (error) {
      setActionError(
        error instanceof ApiError ? error.message : "Failed to delete judgment.",
      );
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Ingestion Status &amp; Source PDF</CardTitle>
            <JudgmentStatusBadge status={judgment.status} />
          </div>
          <CardDescription>
            {judgment.originalFilename} · {formatFileSize(judgment.fileSizeBytes)}
            {judgment.pageCount !== null ? ` · ${judgment.pageCount} pages` : ""}
          </CardDescription>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleViewPdf}
            disabled={isLoadingPdf}
          >
            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isLoadingPdf ? "Loading PDF..." : "View PDF"}</span>
          </Button>

          {!confirmingDelete ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmingDelete(true)}
            >
              <Trash2 className="h-3.5 w-3.5 text-destructive" aria-hidden="true" />
              <span>Delete</span>
            </Button>
          ) : (
            <div className="flex items-center gap-2">
              <Button
                variant="destructive"
                size="sm"
                onClick={handleConfirmDelete}
                disabled={deleteMutation.isPending}
              >
                {deleteMutation.isPending ? "Deleting..." : "Confirm delete"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setConfirmingDelete(false)}
                disabled={deleteMutation.isPending}
              >
                Cancel
              </Button>
            </div>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        <dl className="grid grid-cols-2 gap-3 rounded-md border border-border bg-surface p-3 text-xs sm:grid-cols-4">
          <div>
            <dt className="text-ink-muted">Indexed Chunks</dt>
            <dd className="mt-0.5 font-medium text-ink">{chunkCount}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Native Pages</dt>
            <dd className="mt-0.5 font-medium text-ink">
              {extractionSummary ? extractionSummary.nativePageCount : "—"}
            </dd>
          </div>
          <div>
            <dt className="text-ink-muted">OCR Pages</dt>
            <dd className="mt-0.5 font-medium text-ink">
              {extractionSummary ? extractionSummary.ocrPageCount : "—"}
            </dd>
          </div>
          <div>
            <dt className="text-ink-muted">Pipeline Progress</dt>
            <dd className="mt-0.5 font-medium text-ink">
              {latestJob ? `${latestJob.stage} (${latestJob.progressPercent}%)` : "—"}
            </dd>
          </div>
        </dl>

        {judgment.status === "FAILED" ? (
          <div
            role="alert"
            className="flex flex-col gap-3 rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <p className="font-semibold">
                  Ingestion failed{judgment.errorCode ? ` (${judgment.errorCode})` : ""}
                </p>
                <p className="mt-0.5">
                  {judgment.errorMessage || "An error occurred while processing this judgment."}
                </p>
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={handleRetry}
              disabled={retryMutation.isPending}
              className="shrink-0 bg-canvas text-ink"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{retryMutation.isPending ? "Retrying..." : "Retry ingestion"}</span>
            </Button>
          </div>
        ) : null}

        {actionError ? (
          <p role="alert" className="text-xs text-destructive">
            {actionError}
          </p>
        ) : null}

        {pdfPreviewUrl ? (
          <div className="space-y-2 rounded-md border border-border bg-surface p-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-ink">Authorized PDF Preview</span>
              <div className="flex items-center gap-2">
                <a
                  href={pdfPreviewUrl}
                  download={judgment.originalFilename}
                  className="text-xs font-medium text-accent hover:underline"
                >
                  Download PDF
                </a>
                <Button variant="ghost" size="sm" onClick={handleClosePdfPreview}>
                  Close preview
                </Button>
              </div>
            </div>
            <iframe
              title={`PDF Preview: ${judgment.originalFilename}`}
              src={pdfPreviewUrl}
              className="h-96 w-full rounded border border-border bg-canvas"
            />
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
