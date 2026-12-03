import { useState } from "react";
import { FileDown } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  useJudgmentEntitiesQuery,
  useJudgmentSummaryQuery,
  useJudgmentTimelineQuery,
  useRefreshEntitiesTimelineMutation,
  useSummarizeJudgmentMutation,
} from "@/features/analysis/analysis.api";
import {
  EntitiesTabContent,
  TimelineTabContent,
} from "@/features/analysis/entities-timeline-tabs";
import { SummaryTabContent } from "@/features/analysis/summary-tab-content";
import { ApiError } from "@/lib/api-client";

export interface JudgmentAnalysisPanelProps {
  judgmentId: string;
  isCompleted: boolean;
}

export function JudgmentAnalysisPanel({
  judgmentId,
  isCompleted,
}: JudgmentAnalysisPanelProps) {
  const [activeTab, setActiveTab] = useState<"summary" | "entities" | "timeline">("summary");
  const [actionError, setActionError] = useState<string | null>(null);

  const summaryQuery = useJudgmentSummaryQuery(judgmentId, isCompleted);
  const entitiesQuery = useJudgmentEntitiesQuery(
    judgmentId,
    isCompleted && activeTab === "entities",
  );
  const timelineQuery = useJudgmentTimelineQuery(
    judgmentId,
    isCompleted && activeTab === "timeline",
  );

  const summarizeMutation = useSummarizeJudgmentMutation(judgmentId);
  const refreshExtractionMutation = useRefreshEntitiesTimelineMutation(judgmentId);

  const handleSummarize = async (forceRefresh: boolean) => {
    setActionError(null);
    try {
      await summarizeMutation.mutateAsync(forceRefresh);
    } catch (error) {
      setActionError(error instanceof ApiError ? error.message : "Failed to summarize judgment.");
    }
  };

  const handleRefreshExtraction = async () => {
    setActionError(null);
    try {
      await refreshExtractionMutation.mutateAsync();
    } catch (error) {
      setActionError(error instanceof ApiError ? error.message : "Failed to extract analysis.");
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle>AI Legal Analysis</CardTitle>
          <CardDescription>
            Structured brief, normalized statutory entities, and chronological case timeline.
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={activeTab === "summary" ? "default" : "outline"}
            onClick={() => setActiveTab("summary")}
          >
            Summary
          </Button>
          <Button
            type="button"
            size="sm"
            variant={activeTab === "entities" ? "default" : "outline"}
            onClick={() => setActiveTab("entities")}
            disabled={!isCompleted}
          >
            Entities
          </Button>
          <Button
            type="button"
            size="sm"
            variant={activeTab === "timeline" ? "default" : "outline"}
            onClick={() => setActiveTab("timeline")}
            disabled={!isCompleted}
          >
            Timeline
          </Button>
          {isCompleted ? (
            <Link
              to={`/reports?summaryJudgmentId=${encodeURIComponent(judgmentId)}`}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-canvas px-2.5 text-xs font-medium text-ink hover:bg-muted"
            >
              <FileDown className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Export Brief</span>
            </Link>
          ) : null}
        </div>
      </CardHeader>

      <CardContent className="space-y-4 pt-4">
        {!isCompleted ? (
          <p className="text-xs text-ink-secondary">
            Complete judgment ingestion before running AI summarization or timeline extraction.
          </p>
        ) : null}

        {actionError ? (
          <div
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive"
          >
            {actionError}
          </div>
        ) : null}

        {isCompleted && activeTab === "summary" ? (
          summaryQuery.isLoading ? (
            <p className="text-xs text-ink-secondary">Loading saved summary...</p>
          ) : (
            <SummaryTabContent
              summary={summaryQuery.data?.summary ?? null}
              isGenerating={summarizeMutation.isPending}
              onGenerate={handleSummarize}
            />
          )
        ) : null}

        {isCompleted && activeTab === "entities" ? (
          <EntitiesTabContent
            entities={entitiesQuery.data?.entities ?? []}
            isError={entitiesQuery.isError}
            error={entitiesQuery.error}
            isRefreshing={refreshExtractionMutation.isPending}
            onRefresh={handleRefreshExtraction}
          />
        ) : null}

        {isCompleted && activeTab === "timeline" ? (
          <TimelineTabContent
            timeline={timelineQuery.data?.timeline ?? []}
            isError={timelineQuery.isError}
            error={timelineQuery.error}
            isRefreshing={refreshExtractionMutation.isPending}
            onRefresh={handleRefreshExtraction}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}
