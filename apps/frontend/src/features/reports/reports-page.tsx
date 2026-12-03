import { useState } from "react";
import { Download, FileText, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ReportExportForm } from "@/features/reports/report-export-form";
import {
  downloadAuthorizedReportBlob,
  useDeleteReportMutation,
  useReportsQuery,
} from "@/features/reports/reports.api";
import type { ResearchReportDto } from "@/features/reports/reports.schemas";
import { ApiError } from "@/lib/api-client";

export function ReportsPage() {
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [previewMarkdown, setPreviewMarkdown] = useState<string | null>(null);

  const reportsQuery = useReportsQuery();
  const deleteMutation = useDeleteReportMutation();

  const handleDownload = async (report: ResearchReportDto) => {
    setDownloadError(null);
    try {
      const blob = await downloadAuthorizedReportBlob(report.id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      const ext = report.format === "PDF" ? "pdf" : "md";
      anchor.download = `${report.title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "report"}.${ext}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setDownloadError(error instanceof ApiError ? error.message : "Failed to download report.");
    }
  };

  return (
    <section aria-labelledby="reports-heading" className="space-y-6">
      <div className="space-y-1">
        <h1 id="reports-heading" className="text-xl font-semibold tracking-tight text-ink">
          Research Reports &amp; Exports
        </h1>
        <p className="text-sm text-ink-secondary">
          Compile private judgments, summaries, and cited Q&amp;A sessions into PDF or Markdown briefs.
        </p>
      </div>

      <ReportExportForm onMarkdownPreview={setPreviewMarkdown} />

      {downloadError ? (
        <div
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive"
        >
          {downloadError}
        </div>
      ) : null}

      {previewMarkdown ? (
        <Card>
          <CardHeader>
            <CardTitle>Markdown Preview</CardTitle>
          </CardHeader>
          <CardContent>
            <pre className="max-h-72 overflow-auto rounded-md border border-border bg-surface p-3 text-xs text-ink">
              {previewMarkdown}
            </pre>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Exported Reports</CardTitle>
        </CardHeader>
        <CardContent>
          {(reportsQuery.data?.items ?? []).length === 0 ? (
            <p className="text-sm text-ink-secondary">No research reports exported yet.</p>
          ) : (
            <ul className="divide-y divide-border">
              {(reportsQuery.data?.items ?? []).map((rep) => (
                <li
                  key={rep.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
                >
                  <div className="flex items-center gap-2.5">
                    <FileText className="h-4 w-4 text-accent" aria-hidden="true" />
                    <div>
                      <div className="font-medium text-ink">{rep.title}</div>
                      <div className="text-xs text-ink-secondary">
                        {rep.format}
                        {rep.byteSize ? ` · ${Math.max(1, Math.round(rep.byteSize / 1024))} KB` : ""}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => handleDownload(rep)}
                      aria-label={`Download ${rep.title}`}
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Download</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => deleteMutation.mutate(rep.id)}
                      aria-label={`Delete ${rep.title}`}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-destructive" aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
