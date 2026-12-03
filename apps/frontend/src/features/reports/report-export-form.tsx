import { useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useJudgmentsQuery } from "@/features/judgments/judgments.api";
import { useExportReportMutation } from "@/features/reports/reports.api";
import { useChatSessionsQuery } from "@/features/research/research.api";
import { useWorkspacesQuery } from "@/features/workspaces/workspaces.api";
import { ApiError } from "@/lib/api-client";

export interface ReportExportFormProps {
  onMarkdownPreview: (markdown: string | null) => void;
}

export function ReportExportForm({ onMarkdownPreview }: ReportExportFormProps) {
  const [searchParams] = useSearchParams();
  const [title, setTitle] = useState("Legal Research Brief");
  const [format, setFormat] = useState<"PDF" | "MARKDOWN">("PDF");
  const [workspaceId, setWorkspaceId] = useState(searchParams.get("workspaceId") ?? "");
  const [summaryJudgmentId, setSummaryJudgmentId] = useState(
    searchParams.get("summaryJudgmentId") ?? "",
  );
  const [chatSessionId, setChatSessionId] = useState(searchParams.get("chatSessionId") ?? "");
  const [customNotes, setCustomNotes] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const workspacesQuery = useWorkspacesQuery();
  const judgmentsQuery = useJudgmentsQuery(1, 100);
  const sessionsQuery = useChatSessionsQuery();
  const exportMutation = useExportReportMutation();

  const handleExport = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    onMarkdownPreview(null);
    try {
      const result = await exportMutation.mutateAsync({
        title: title.trim(),
        format,
        ...(workspaceId ? { workspaceId } : {}),
        ...(summaryJudgmentId ? { summaryJudgmentId } : {}),
        ...(chatSessionId ? { chatSessionId } : {}),
        ...(customNotes.trim() ? { customNotes: customNotes.trim() } : {}),
      });
      if (result.contentMarkdown) {
        onMarkdownPreview(result.contentMarkdown);
      }
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : "Report export failed.");
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Generate Report</CardTitle>
        <CardDescription>
          Choose at least one source or custom counsel notes to compile into an exportable report.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleExport} className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="report-title">Report Title</Label>
            <Input
              id="report-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="report-format">Export Format</Label>
            <select
              id="report-format"
              value={format}
              onChange={(e) => setFormat(e.target.value as "PDF" | "MARKDOWN")}
              className="h-9 w-full rounded-md border border-border bg-canvas px-3 text-sm text-ink"
            >
              <option value="PDF">PDF (.pdf via SeaweedFS)</option>
              <option value="MARKDOWN">Markdown (.md)</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="report-judgment">Analyzed Judgment (Optional)</Label>
            <select
              id="report-judgment"
              value={summaryJudgmentId}
              onChange={(e) => setSummaryJudgmentId(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-canvas px-3 text-sm text-ink"
            >
              <option value="">None</option>
              {(judgmentsQuery.data?.items ?? [])
                .filter((j) => j.status === "COMPLETED")
                .map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.caseTitle ?? j.originalFilename}
                  </option>
                ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="report-chat">Grounded Q&amp;A Session (Optional)</Label>
            <select
              id="report-chat"
              value={chatSessionId}
              onChange={(e) => setChatSessionId(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-canvas px-3 text-sm text-ink"
            >
              <option value="">None</option>
              {(sessionsQuery.data?.items ?? []).map((sess) => (
                <option key={sess.id} value={sess.id}>
                  {sess.title}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5 md:col-span-2">
            <Label htmlFor="report-workspace">Workspace Context (Optional)</Label>
            <select
              id="report-workspace"
              value={workspaceId}
              onChange={(e) => setWorkspaceId(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-canvas px-3 text-sm text-ink"
            >
              <option value="">None</option>
              {(workspacesQuery.data?.items ?? []).map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5 md:col-span-2">
            <Label htmlFor="report-notes">Counsel Notes (Optional)</Label>
            <textarea
              id="report-notes"
              rows={3}
              value={customNotes}
              onChange={(e) => setCustomNotes(e.target.value)}
              placeholder="Additional legal submissions, hearing observations, or synthesis notes..."
              className="w-full rounded-md border border-border bg-canvas px-3 py-2 text-sm text-ink"
            />
          </div>

          {errorMessage ? (
            <div
              role="alert"
              className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive md:col-span-2"
            >
              {errorMessage}
            </div>
          ) : null}

          <div className="md:col-span-2">
            <Button type="submit" disabled={exportMutation.isPending}>
              {exportMutation.isPending ? "Compiling..." : "Export Report"}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
