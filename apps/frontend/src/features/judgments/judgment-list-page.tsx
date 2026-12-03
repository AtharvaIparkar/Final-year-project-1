import { useCallback, useState } from "react";
import { ArrowRight, FileText } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiError } from "@/lib/api-client";
import { useJudgmentsQuery } from "@/features/judgments/judgments.api";
import { formatFileSize } from "@/features/judgments/judgments.schemas";
import { JudgmentStatusBadge } from "@/features/judgments/judgment-status-badge";
import { UploadJudgmentPanel } from "@/features/judgments/upload-judgment-panel";

export function JudgmentListPage() {
  const [page, setPage] = useState(1);
  const limit = 20;
  const judgmentsQuery = useJudgmentsQuery(page, limit);

  const handleUploaded = useCallback(() => {
    setPage(1);
  }, []);

  const total = judgmentsQuery.data?.total ?? 0;
  const items = judgmentsQuery.data?.items ?? [];
  const totalPages = Math.max(1, Math.ceil(total / limit));

  return (
    <section aria-labelledby="judgments-heading" className="space-y-6">
      <div className="space-y-1">
        <h1 id="judgments-heading" className="text-xl font-semibold tracking-tight text-ink">
          Judgment Corpus
        </h1>
        <p className="text-sm text-ink-secondary">
          Upload Indian Supreme Court and High Court judgments and monitor indexing progress.
        </p>
      </div>

      <UploadJudgmentPanel onUploaded={handleUploaded} />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center justify-between">
            <span>Uploaded Judgments</span>
            {judgmentsQuery.data ? (
              <span className="text-xs font-normal text-ink-muted">
                {total} {total === 1 ? "document" : "documents"}
              </span>
            ) : null}
          </CardTitle>
          <CardDescription>
            Strictly isolated private documents stored and indexed per account.
          </CardDescription>
        </CardHeader>

        <CardContent>
          {judgmentsQuery.isLoading ? (
            <p className="text-sm text-ink-secondary">Loading judgments...</p>
          ) : judgmentsQuery.isError ? (
            <div
              role="alert"
              className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive"
            >
              {judgmentsQuery.error instanceof ApiError
                ? judgmentsQuery.error.message
                : "Failed to load uploaded judgments."}
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-md border border-dashed border-border bg-surface p-6 text-center">
              <FileText className="mx-auto h-6 w-6 text-ink-muted" aria-hidden="true" />
              <p className="mt-2 text-sm font-medium text-ink">No judgments uploaded yet</p>
              <p className="mt-1 text-xs text-ink-secondary">
                Select a court judgment PDF above to begin extraction and indexing.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-border rounded-md border border-border">
              {items.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        to={`/judgments/${item.id}`}
                        className="truncate text-sm font-medium text-ink hover:text-accent hover:underline"
                      >
                        {item.caseTitle ?? item.originalFilename}
                      </Link>
                      <JudgmentStatusBadge status={item.status} />
                    </div>
                    <p className="truncate text-xs text-ink-secondary">
                      {item.originalFilename} · {formatFileSize(item.fileSizeBytes)}
                      {item.pageCount !== null ? ` · ${item.pageCount} pages` : ""}
                      {item.courtName ? ` · ${item.courtName}` : ""}
                      {item.neutralCitation ? ` · ${item.neutralCitation}` : ""}
                    </p>
                    {item.status === "FAILED" && item.errorMessage ? (
                      <p className="text-xs text-destructive">
                        {item.errorCode ? `${item.errorCode}: ` : ""}
                        {item.errorMessage}
                      </p>
                    ) : null}
                  </div>

                  <Link
                    to={`/judgments/${item.id}`}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-canvas px-3 py-1.5 text-xs font-medium text-ink hover:bg-muted"
                  >
                    <span>Inspect</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                </div>
              ))}
            </div>
          )}

          {totalPages > 1 ? (
            <div className="mt-4 flex items-center justify-between text-xs text-ink-secondary">
              <span>
                Page {page} of {totalPages}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page <= 1}
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={page >= totalPages}
                >
                  Next
                </Button>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </section>
  );
}
