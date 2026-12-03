import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, BookOpen, FileCheck2, FileText, FolderKanban, GitCompare, MessageSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useDashboardSummaryQuery } from "@/features/analysis/analysis.api";
import { useAuth } from "@/features/auth/auth-context";

export function WorkspaceHomePage() {
  const { revokeAllSessions } = useAuth();
  const [isRevokingSessions, setIsRevokingSessions] = useState(false);
  const summaryQuery = useDashboardSummaryQuery();
  const metrics = summaryQuery.data?.metrics;

  const handleRevokeAll = async () => {
    setIsRevokingSessions(true);
    try {
      await revokeAllSessions();
    } finally {
      setIsRevokingSessions(false);
    }
  };

  const metricCards = [
    {
      label: "Private Judgments",
      value: metrics ? String(metrics.totalJudgments) : summaryQuery.isLoading ? "..." : "0",
      sub: metrics ? `${metrics.completedJudgments} ready · ${metrics.failedJudgments} failed` : "Account scoped",
      icon: FileText,
    },
    {
      label: "Research Workspaces",
      value: metrics ? String(metrics.workspaces) : summaryQuery.isLoading ? "..." : "0",
      sub: `${metrics?.chatSessions ?? 0} saved Q&A sessions`,
      icon: FolderKanban,
    },
    {
      label: "Structured Summaries",
      value: metrics ? String(metrics.summariesGenerated) : summaryQuery.isLoading ? "..." : "0",
      sub: "Facts, issues, holding & ratio",
      icon: FileCheck2,
    },
    {
      label: "Exported Reports",
      value: metrics ? String(metrics.reportsExported) : summaryQuery.isLoading ? "..." : "0",
      sub: "PDF & Markdown briefs",
      icon: BookOpen,
    },
  ];

  return (
    <section aria-labelledby="workspace-heading" className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 id="workspace-heading" className="text-xl font-semibold tracking-tight text-ink">
            Research Workspace
          </h1>
          <p className="text-sm text-ink-secondary">
            Live metrics and quick access to your private Supreme Court and High Court corpus.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isRevokingSessions}
          onClick={() => void handleRevokeAll()}
        >
          {isRevokingSessions ? "Revoking..." : "Revoke all active sessions"}
        </Button>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {metricCards.map((card) => {
          const Icon = card.icon;
          return (
            <Card key={card.label} className="bg-surface">
              <CardHeader className="pb-2">
                <CardDescription className="flex items-center justify-between">
                  <span>{card.label}</span>
                  <Icon className="h-4 w-4 text-accent" aria-hidden="true" />
                </CardDescription>
                <CardTitle className="text-2xl font-semibold tabular-nums">
                  {card.value}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-xs text-ink-secondary">{card.sub}</p>
              </CardContent>
            </Card>
          );
        })}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Recent Judgments</CardTitle>
            <CardDescription>Latest case PDFs ingested in your private workspace.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            {(summaryQuery.data?.recentJudgments ?? []).length === 0 ? (
              <p className="text-xs text-ink-secondary">
                No judgments ingested yet. Upload a court PDF to begin analysis.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {(summaryQuery.data?.recentJudgments ?? []).map((item) => (
                  <li key={item.id} className="flex items-center justify-between gap-2 py-2">
                    <div className="min-w-0">
                      <Link
                        to={`/judgments/${item.id}`}
                        className="block truncate font-medium text-ink hover:underline"
                      >
                        {item.title}
                      </Link>
                      <span className="text-xs text-ink-secondary">
                        {item.courtName ?? "Court unspecified"}
                        {item.neutralCitation ? ` · ${item.neutralCitation}` : ""}
                      </span>
                    </div>
                    <span className="shrink-0 rounded border border-border bg-surface px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary">
                      {item.status}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Quick Research Workflows</CardTitle>
            <CardDescription>Jump directly to grounded retrieval, comparison, or brief exports.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-2 text-sm">
            <Link
              to="/research"
              className="flex items-center justify-between rounded-md border border-border bg-surface px-3 py-2.5 font-medium text-ink hover:bg-muted"
            >
              <span className="flex items-center gap-2">
                <MessageSquare className="h-4 w-4 text-accent" aria-hidden="true" />
                <span>Ask Grounded Legal Questions</span>
              </span>
              <ArrowRight className="h-4 w-4 text-ink-muted" aria-hidden="true" />
            </Link>
            <Link
              to="/compare"
              className="flex items-center justify-between rounded-md border border-border bg-surface px-3 py-2.5 font-medium text-ink hover:bg-muted"
            >
              <span className="flex items-center gap-2">
                <GitCompare className="h-4 w-4 text-accent" aria-hidden="true" />
                <span>Compare Multiple Judgments</span>
              </span>
              <ArrowRight className="h-4 w-4 text-ink-muted" aria-hidden="true" />
            </Link>
            <Link
              to="/reports"
              className="flex items-center justify-between rounded-md border border-border bg-surface px-3 py-2.5 font-medium text-ink hover:bg-muted"
            >
              <span className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-accent" aria-hidden="true" />
                <span>Compile &amp; Export PDF / Markdown Briefs</span>
              </span>
              <ArrowRight className="h-4 w-4 text-ink-muted" aria-hidden="true" />
            </Link>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}
