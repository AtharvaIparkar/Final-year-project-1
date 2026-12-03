import { Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { StructuredSummaryDto } from "@/features/analysis/analysis.schemas";
import { VerificationStatusBadge } from "@/features/research/verification-badge";

export interface SummaryTabContentProps {
  summary: StructuredSummaryDto | null;
  isGenerating: boolean;
  onGenerate: (forceRefresh: boolean) => void;
}

export function SummaryTabContent({
  summary,
  isGenerating,
  onGenerate,
}: SummaryTabContentProps) {
  if (!summary) {
    return (
      <div className="space-y-3 rounded-md border border-border bg-surface p-4 text-sm">
        <p className="text-ink-secondary">
          Generate a structured legal brief covering material facts, issues framed, counsel
          arguments, holding, and ratio decidendi with deterministic citation checks.
        </p>
        <Button size="sm" onClick={() => onGenerate(false)} disabled={isGenerating}>
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{isGenerating ? "Summarizing..." : "Generate Structured Summary"}</span>
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <VerificationStatusBadge status={summary.verificationStatus} />
          <span className="text-xs text-ink-muted">
            {summary.provider}/{summary.model}
          </span>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => onGenerate(true)}
          disabled={isGenerating}
        >
          {isGenerating ? "Refreshing..." : "Regenerate Summary"}
        </Button>
      </div>

      <div className="space-y-1">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-secondary">Facts</h3>
        <p className="leading-relaxed text-ink">{summary.facts}</p>
      </div>

      {summary.issues.length > 0 ? (
        <div className="space-y-1">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-secondary">
            Issues Framed
          </h3>
          <ul className="list-disc space-y-1 pl-5 text-ink">
            {summary.issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="grid gap-3 md:grid-cols-2">
        <div className="rounded-md border border-border bg-surface p-3">
          <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-secondary">
            Petitioner / Appellant Arguments
          </h4>
          {summary.arguments.petitioner.length === 0 ? (
            <p className="text-xs text-ink-muted">None extracted.</p>
          ) : (
            <ul className="list-disc space-y-1 pl-4 text-xs text-ink">
              {summary.arguments.petitioner.map((arg) => (
                <li key={`pet-${arg}`}>{arg}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="rounded-md border border-border bg-surface p-3">
          <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-secondary">
            Respondent / State Arguments
          </h4>
          {summary.arguments.respondent.length === 0 ? (
            <p className="text-xs text-ink-muted">None extracted.</p>
          ) : (
            <ul className="list-disc space-y-1 pl-4 text-xs text-ink">
              {summary.arguments.respondent.map((arg) => (
                <li key={`res-${arg}`}>{arg}</li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="space-y-1">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-secondary">
          Holding &amp; Disposition
        </h3>
        <p className="leading-relaxed text-ink">{summary.holding}</p>
      </div>

      <div className="space-y-1">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-secondary">
          Ratio Decidendi
        </h3>
        <p className="leading-relaxed text-ink">{summary.ratioDecidendi}</p>
      </div>

      {summary.citedPrecedents.length > 0 ? (
        <div className="space-y-1">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-secondary">
            Cited Precedents
          </h3>
          <ul className="list-disc space-y-1 pl-5 text-xs text-ink-secondary">
            {summary.citedPrecedents.map((prec) => (
              <li key={prec}>{prec}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
