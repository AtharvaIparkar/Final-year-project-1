import { ArrowLeft } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { ApiError } from "@/lib/api-client";
import { JudgmentAnalysisPanel } from "@/features/analysis/judgment-analysis-panel";
import { useJudgmentDetailQuery } from "@/features/judgments/judgments.api";
import { JudgmentMetadataForm } from "@/features/judgments/judgment-metadata-form";
import { JudgmentStatusCard } from "@/features/judgments/judgment-status-card";

export function JudgmentDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  const detailQuery = useJudgmentDetailQuery(id);

  if (detailQuery.isLoading) {
    return (
      <section aria-label="Judgment details" className="space-y-4">
        <Link
          to="/judgments"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary hover:text-ink"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Back to Judgments</span>
        </Link>
        <p className="text-sm text-ink-secondary">Loading judgment details...</p>
      </section>
    );
  }

  if (detailQuery.isError || !detailQuery.data) {
    return (
      <section aria-label="Judgment details" className="space-y-4">
        <Link
          to="/judgments"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary hover:text-ink"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Back to Judgments</span>
        </Link>
        <div
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-destructive"
        >
          {detailQuery.error instanceof ApiError
            ? detailQuery.error.message
            : "Judgment could not be loaded."}
        </div>
      </section>
    );
  }

  const { judgment, latestJob, chunkCount, extractionSummary } = detailQuery.data;

  return (
    <section aria-labelledby="judgment-detail-heading" className="space-y-6">
      <div className="space-y-2">
        <Link
          to="/judgments"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary hover:text-ink"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Back to Judgments</span>
        </Link>
        <h1 id="judgment-detail-heading" className="text-xl font-semibold tracking-tight text-ink">
          {judgment.caseTitle ?? judgment.originalFilename}
        </h1>
      </div>

      <JudgmentStatusCard
        judgment={judgment}
        latestJob={latestJob}
        chunkCount={chunkCount}
        extractionSummary={extractionSummary}
      />

      <JudgmentMetadataForm judgment={judgment} />

      <JudgmentAnalysisPanel
        judgmentId={judgment.id}
        isCompleted={judgment.status === "COMPLETED"}
      />
    </section>
  );
}
