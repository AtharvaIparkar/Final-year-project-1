import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  useAdminAuditLogsQuery,
  useAdminProvidersHealthQuery,
} from "@/features/admin/admin.api";

export function AdminAuditHealthPanel() {
  const [actionFilter, setActionFilter] = useState("");
  const healthQuery = useAdminProvidersHealthQuery();
  const auditQuery = useAdminAuditLogsQuery(actionFilter);
  const health = healthQuery.data;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>Infrastructure &amp; Provider Health</CardTitle>
            <CardDescription>
              Sanitized status across PostgreSQL, Redis, SeaweedFS S3, and AI runtime configuration.
            </CardDescription>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void healthQuery.refetch()}
            disabled={healthQuery.isFetching}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Refresh Health</span>
          </Button>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {health ? (
            <>
              <div className="grid gap-3 sm:grid-cols-4">
                {(
                  [
                    ["PostgreSQL", health.services.postgres],
                    ["Redis", health.services.redis],
                    ["SeaweedFS S3", health.services.storage],
                    ["AI Service", health.services.aiService],
                  ] as const
                ).map(([label, state]) => (
                  <div
                    key={label}
                    className="rounded-md border border-border bg-surface px-3 py-2"
                  >
                    <div className="text-xs text-ink-secondary">{label}</div>
                    <div
                      className={`font-semibold uppercase ${
                        state === "ok" ? "text-emerald-700" : "text-destructive"
                      }`}
                    >
                      {state}
                    </div>
                  </div>
                ))}
              </div>
              {health.embeddingConfig ? (
                <p className="text-xs text-ink-secondary">
                  Active Embedding Index: {health.embeddingConfig.provider}/
                  {health.embeddingConfig.modelName}@{health.embeddingConfig.modelVersion} (
                  {health.embeddingConfig.dimensions}d)
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-xs text-ink-secondary">Checking provider health...</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>Audit Log Explorer</CardTitle>
            <CardDescription>Redacted security and workflow events.</CardDescription>
          </div>
          <Input
            aria-label="Filter audit logs by action"
            placeholder="Filter action (e.g. ADMIN_JOB_RETRIED)..."
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value)}
            className="sm:w-64"
          />
        </CardHeader>
        <CardContent>
          {(auditQuery.data?.items ?? []).length === 0 ? (
            <p className="text-sm text-ink-secondary">No audit log entries matched.</p>
          ) : (
            <ul className="divide-y divide-border rounded-md border border-border">
              {(auditQuery.data?.items ?? []).map((entry) => (
                <li key={entry.id} className="px-3 py-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-ink">{entry.action}</span>
                    <span className="text-ink-muted">{entry.createdAt}</span>
                  </div>
                  <div className="text-ink-secondary">
                    Actor: {entry.actorEmail ?? "system"} · Resource: {entry.resourceType}
                    {entry.resourceId ? ` (${entry.resourceId})` : ""}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
