import { useEffect, useState } from "react";
import { BookOpen, Eye, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { fetchAuthorizedJudgmentPdfBlob } from "@/features/judgments/judgments.api";
import { useJudgmentChunksQuery } from "@/features/research/research.api";
import type { SearchPassageHitDto } from "@/features/research/research.schemas";
import { ApiError } from "@/lib/api-client";
import { cn } from "@/lib/cn";

export interface PassageViewerPaneProps {
  passages: SearchPassageHitDto[];
  highlightedChunkId: string | null;
  activeJudgmentId: string | null;
  onSelectChunk?: (chunkId: string, judgmentId: string) => void;
}

export function PassageViewerPane({
  passages,
  highlightedChunkId,
  activeJudgmentId,
  onSelectChunk,
}: PassageViewerPaneProps) {
  const [viewMode, setViewMode] = useState<"passages" | "document" | "pdf">("passages");
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [isLoadingPdf, setIsLoadingPdf] = useState(false);

  const chunksQuery = useJudgmentChunksQuery(
    viewMode === "document" ? activeJudgmentId : null,
  );

  useEffect(() => {
    if (highlightedChunkId && activeJudgmentId && viewMode === "pdf") {
      setViewMode("passages");
    }
  }, [activeJudgmentId, highlightedChunkId, viewMode]);

  useEffect(() => {
    return () => {
      if (pdfUrl) {
        URL.revokeObjectURL(pdfUrl);
      }
    };
  }, [pdfUrl]);

  const handleLoadPdf = async () => {
    if (!activeJudgmentId) {
      return;
    }
    setPdfError(null);
    setIsLoadingPdf(true);
    try {
      const blob = await fetchAuthorizedJudgmentPdfBlob(activeJudgmentId);
      if (pdfUrl) {
        URL.revokeObjectURL(pdfUrl);
      }
      setPdfUrl(URL.createObjectURL(blob));
      setViewMode("pdf");
    } catch (error) {
      setPdfError(error instanceof ApiError ? error.message : "Failed to load source PDF.");
    } finally {
      setIsLoadingPdf(false);
    }
  };

  return (
    <Card className="flex flex-col">
      <CardHeader className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-accent" aria-hidden="true" />
            <span>Evidence &amp; Judgment Viewer</span>
          </CardTitle>
          <CardDescription>
            Click any citation badge in Q&amp;A or search results to inspect exact source text.
          </CardDescription>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button
            variant={viewMode === "passages" ? "default" : "outline"}
            size="sm"
            onClick={() => setViewMode("passages")}
          >
            Passages ({passages.length})
          </Button>
          <Button
            variant={viewMode === "document" ? "default" : "outline"}
            size="sm"
            disabled={!activeJudgmentId}
            onClick={() => setViewMode("document")}
          >
            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Full Text</span>
          </Button>
          <Button
            variant={viewMode === "pdf" ? "default" : "outline"}
            size="sm"
            disabled={!activeJudgmentId || isLoadingPdf}
            onClick={handleLoadPdf}
          >
            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isLoadingPdf ? "Loading..." : "PDF"}</span>
          </Button>
        </div>
      </CardHeader>

      <CardContent className="max-h-[36rem] space-y-3 overflow-y-auto pt-4">
        {pdfError ? (
          <p role="alert" className="text-xs text-destructive">
            {pdfError}
          </p>
        ) : null}

        {viewMode === "pdf" && pdfUrl ? (
          <iframe
            title="Source judgment PDF"
            src={pdfUrl}
            className="h-[30rem] w-full rounded border border-border bg-canvas"
          />
        ) : null}

        {viewMode === "document" ? (
          chunksQuery.isLoading ? (
            <p className="text-xs text-ink-secondary">Loading full extracted judgment passages...</p>
          ) : chunksQuery.isError ? (
            <p role="alert" className="text-xs text-destructive">
              Failed to load judgment passages.
            </p>
          ) : (
            <div className="space-y-2.5">
              {(chunksQuery.data?.items ?? []).map((chunk) => {
                const isSelected = highlightedChunkId === chunk.id;
                return (
                  <article
                    key={chunk.id}
                    data-highlighted={isSelected ? "true" : "false"}
                    className={cn(
                      "rounded-md border p-3 text-xs leading-relaxed",
                      isSelected
                        ? "border-accent bg-blue-50/60 ring-1 ring-accent"
                        : "border-border bg-surface",
                    )}
                  >
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-ink-muted">
                      <span>
                        Chunk #{chunk.chunkIndex}
                        {chunk.sectionLabel ? ` · ${chunk.sectionLabel}` : ""}
                      </span>
                      <span>
                        p.{chunk.pageStart}
                        {chunk.pageEnd !== chunk.pageStart ? `–${chunk.pageEnd}` : ""}
                        {chunk.paragraphStart !== null ? ` · ¶${chunk.paragraphStart}` : ""}
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap font-serif text-sm text-ink">{chunk.content}</p>
                  </article>
                );
              })}
            </div>
          )
        ) : null}

        {viewMode === "passages" ? (
          passages.length === 0 ? (
            <p className="py-8 text-center text-xs text-ink-secondary">
              Run a hybrid search or ask a legal research question to inspect retrieved passages.
            </p>
          ) : (
            <div className="space-y-2.5">
              {passages.map((hit) => {
                const isHighlighted = highlightedChunkId === hit.chunkId;
                return (
                  <article
                    key={hit.chunkId}
                    data-highlighted={isHighlighted ? "true" : "false"}
                    onClick={() => onSelectChunk?.(hit.chunkId, hit.judgmentId)}
                    className={cn(
                      "cursor-pointer rounded-md border p-3 transition-colors",
                      isHighlighted
                        ? "border-accent bg-blue-50/70 ring-1 ring-accent"
                        : "border-border bg-surface hover:bg-muted/60",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-ink">
                        {hit.caseTitle ?? "Judgment"}
                        {hit.neutralCitation ? ` (${hit.neutralCitation})` : ""}
                      </span>
                      <span className="text-ink-muted">
                        p.{hit.pageStart}
                        {hit.paragraphStart !== null ? ` · ¶${hit.paragraphStart}` : ""}
                        {hit.rrfScore !== undefined ? ` · RRF ${hit.rrfScore.toFixed(4)}` : ""}
                      </span>
                    </div>
                    {hit.sectionLabel || hit.courtName ? (
                      <p className="mt-0.5 text-[11px] text-ink-secondary">
                        {[hit.courtName, hit.sectionLabel].filter(Boolean).join(" · ")}
                      </p>
                    ) : null}
                    <p className="mt-2 whitespace-pre-wrap font-serif text-sm leading-relaxed text-ink">
                      {hit.content}
                    </p>
                  </article>
                );
              })}
            </div>
          )
        ) : null}
      </CardContent>
    </Card>
  );
}
