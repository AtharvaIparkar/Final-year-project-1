import { useMemo, useState, type FormEvent } from "react";
import { GitCompare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCompareJudgmentsMutation } from "@/features/analysis/analysis.api";
import { useJudgmentsQuery } from "@/features/judgments/judgments.api";
import { VerificationStatusBadge } from "@/features/research/verification-badge";
import { ApiError } from "@/lib/api-client";

export function ComparePage() {
  const judgmentsQuery = useJudgmentsQuery(1, 100);
  const compareMutation = useCompareJudgmentsMutation();

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [focusQuestion, setFocusQuestion] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const readyJudgments = useMemo(
    () => (judgmentsQuery.data?.items ?? []).filter((j) => j.status === "COMPLETED"),
    [judgmentsQuery.data?.items],
  );

  const toggleJudgment = (id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) {
        return prev.filter((item) => item !== id);
      }
      if (prev.length >= 5) {
        return prev;
      }
      return [...prev, id];
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    if (selectedIds.length < 2) {
      setErrorMessage("Select between 2 and 5 ready judgments to compare.");
      return;
    }
    try {
      await compareMutation.mutateAsync({
        judgmentIds: selectedIds,
        ...(focusQuestion.trim() ? { focusQuestion: focusQuestion.trim() } : {}),
      });
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : "Failed to compare judgments.");
    }
  };

  const comparison = compareMutation.data;

  return (
    <section aria-labelledby="compare-heading" className="space-y-6">
      <div className="space-y-1">
        <h1 id="compare-heading" className="text-xl font-semibold tracking-tight text-ink">
          Multi-Judgment Comparison
        </h1>
        <p className="text-sm text-ink-secondary">
          Compare 2 to 5 completed judgments across holdings, ratio decidendi, and diverging views.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <GitCompare className="h-4 w-4 text-accent" aria-hidden="true" />
            <span>Select Judgments ({selectedIds.length}/5 selected)</span>
          </CardTitle>
          <CardDescription>Only ingested Ready judgments are eligible for comparison.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            {readyJudgments.length === 0 ? (
              <p className="text-sm text-ink-secondary">
                Upload and complete ingestion for at least two court judgments first.
              </p>
            ) : (
              <div className="grid gap-2 md:grid-cols-2">
                {readyJudgments.map((j) => {
                  const checked = selectedIds.includes(j.id);
                  return (
                    <label
                      key={j.id}
                      className={`flex cursor-pointer items-start gap-2.5 rounded-md border p-3 text-sm ${
                        checked ? "border-accent bg-surface" : "border-border bg-canvas"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleJudgment(j.id)}
                        className="mt-1"
                        aria-label={`Select ${j.caseTitle ?? j.originalFilename}`}
                      />
                      <div>
                        <div className="font-medium text-ink">
                          {j.caseTitle ?? j.originalFilename}
                        </div>
                        <div className="text-xs text-ink-secondary">
                          {j.courtName ?? "Court unspecified"}
                          {j.neutralCitation ? ` | ${j.neutralCitation}` : ""}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="compare-focus-question">Comparison Focus (Optional)</Label>
              <Input
                id="compare-focus-question"
                value={focusQuestion}
                onChange={(e) => setFocusQuestion(e.target.value)}
                placeholder="e.g. Compare standard of circumstantial proof under Section 302 IPC"
              />
            </div>

            {errorMessage ? (
              <div
                role="alert"
                className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive"
              >
                {errorMessage}
              </div>
            ) : null}

            <Button
              type="submit"
              disabled={selectedIds.length < 2 || compareMutation.isPending}
            >
              {compareMutation.isPending ? "Comparing..." : "Compare Selected Judgments"}
            </Button>
          </form>
        </CardContent>
      </Card>

      {comparison ? (
        <Card>
          <CardHeader className="border-b border-border pb-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle>Comparative Synthesis</CardTitle>
              <div className="flex items-center gap-2">
                <VerificationStatusBadge status={comparison.verificationStatus} />
                <span className="text-xs text-ink-muted">
                  {comparison.provider}/{comparison.model}
                </span>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4 pt-4 text-sm">
            <div>
              <h2 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-secondary">
                Synthesis
              </h2>
              <p className="leading-relaxed text-ink">{comparison.synthesis}</p>
            </div>

            {comparison.sharedIssues.length > 0 ? (
              <div>
                <h2 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-secondary">
                  Shared Legal Issues
                </h2>
                <ul className="list-disc space-y-1 pl-5 text-ink">
                  {comparison.sharedIssues.map((issue) => (
                    <li key={issue}>{issue}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {comparison.divergences.length > 0 ? (
              <div className="space-y-2">
                <h2 className="text-xs font-semibold uppercase tracking-wide text-ink-secondary">
                  Divergences &amp; Distinctions
                </h2>
                {comparison.divergences.map((div) => (
                  <div key={div.topic} className="rounded-md border border-border bg-surface p-3">
                    <div className="font-medium text-ink">{div.topic}</div>
                    <p className="mt-1 text-xs leading-relaxed text-ink-secondary">{div.analysis}</p>
                  </div>
                ))}
              </div>
            ) : null}

            {comparison.precedentsCrossCited.length > 0 ? (
              <div>
                <h2 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-secondary">
                  Cross-Cited Precedents
                </h2>
                <ul className="list-disc space-y-1 pl-5 text-xs text-ink-secondary">
                  {comparison.precedentsCrossCited.map((prec) => (
                    <li key={prec}>{prec}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}
    </section>
  );
}
