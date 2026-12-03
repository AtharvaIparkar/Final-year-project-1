import type { LegalEntityDto, TimelineEventDto } from "@/features/analysis/analysis.schemas";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";

export interface EntitiesTabProps {
  entities: LegalEntityDto[];
  isError: boolean;
  error: unknown;
  isRefreshing: boolean;
  onRefresh: () => void;
}

export function EntitiesTabContent({
  entities,
  isError,
  error,
  isRefreshing,
  onRefresh,
}: EntitiesTabProps) {
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-xs text-ink-secondary">{entities.length} extracted entities</span>
        <Button size="sm" variant="outline" onClick={onRefresh} disabled={isRefreshing}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Refresh Extraction</span>
        </Button>
      </div>
      {isError ? (
        <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive">
          {error instanceof ApiError ? error.message : "Failed to load entities."}
        </div>
      ) : entities.length === 0 ? (
        <p className="text-xs text-ink-secondary">No legal entities detected in this judgment.</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {entities.map((ent) => (
            <li key={ent.id} className="flex flex-col gap-1 px-3 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded border border-border bg-surface px-1.5 py-0.5 font-medium text-ink">
                  {ent.entityType}
                </span>
                <span className="font-semibold text-ink">{ent.name}</span>
                {ent.pageNumber !== null ? (
                  <span className="text-ink-muted">p.{ent.pageNumber}</span>
                ) : null}
                <span className={ent.verified ? "text-emerald-700" : "text-ink-muted"}>
                  {ent.verified ? "Verified span" : "Unaligned"}
                </span>
              </div>
              {ent.contextSnippet ? <p className="text-ink-secondary">{ent.contextSnippet}</p> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export interface TimelineTabProps {
  timeline: TimelineEventDto[];
  isError: boolean;
  error: unknown;
  isRefreshing: boolean;
  onRefresh: () => void;
}

export function TimelineTabContent({
  timeline,
  isError,
  error,
  isRefreshing,
  onRefresh,
}: TimelineTabProps) {
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-xs text-ink-secondary">{timeline.length} chronological events</span>
        <Button size="sm" variant="outline" onClick={onRefresh} disabled={isRefreshing}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Refresh Extraction</span>
        </Button>
      </div>
      {isError ? (
        <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive">
          {error instanceof ApiError ? error.message : "Failed to load timeline."}
        </div>
      ) : timeline.length === 0 ? (
        <p className="text-xs text-ink-secondary">No dated events extracted for this judgment.</p>
      ) : (
        <ol className="space-y-2.5">
          {timeline.map((ev) => (
            <li key={ev.id} className="rounded-md border border-border bg-surface p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-ink">
                  {ev.eventDate} - {ev.title}
                </span>
                <span className={ev.verified ? "text-emerald-700" : "text-ink-muted"}>
                  {ev.verified ? "Verified quote" : "Unverified"}
                  {ev.pageNumber !== null ? ` (p.${ev.pageNumber})` : ""}
                </span>
              </div>
              <p className="mt-1 text-ink-secondary">{ev.description}</p>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
