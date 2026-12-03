import { useState } from "react";
import { RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  useAdminJobsQuery,
  useRetryAdminJobMutation,
} from "@/features/admin/admin.api";
import { ApiError } from "@/lib/api-client";

export function AdminJobsPanel() {
  const [statusFilter, setStatusFilter] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const jobsQuery = useAdminJobsQuery(statusFilter);
  const retryMutation = useRetryAdminJobMutation();

  const handleRetry = async (jobId: string) => {
    setErrorMessage(null);
    try {
      await retryMutation.mutateAsync(jobId);
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : "Failed to retry ingestion job.");
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle>Ingestion Queue Monitor</CardTitle>
          <CardDescription>
            Inspect background BullMQ / Outbox ingestion jobs and safely retry failed runs.
          </CardDescription>
        </div>
        <select
          aria-label="Filter ingestion jobs by status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="h-9 rounded-md border border-border bg-canvas px-3 text-sm text-ink sm:w-48"
        >
          <option value="">All Statuses</option>
          <option value="FAILED">FAILED</option>
          <option value="QUEUED">QUEUED</option>
          <option value="PROCESSING">PROCESSING</option>
          <option value="COMPLETED">COMPLETED</option>
        </select>
      </CardHeader>
      <CardContent className="space-y-3">
        {errorMessage ? (
          <div
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive"
          >
            {errorMessage}
          </div>
        ) : null}

        {jobsQuery.isLoading ? (
          <p className="text-sm text-ink-secondary">Loading ingestion jobs...</p>
        ) : (jobsQuery.data?.items ?? []).length === 0 ? (
          <p className="text-sm text-ink-secondary">No ingestion jobs recorded yet.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {(jobsQuery.data?.items ?? []).map((job) => (
              <li
                key={job.id}
                className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 text-sm"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="truncate font-medium text-ink">
                    {job.judgmentTitle}{" "}
                    <span className="text-xs font-normal text-ink-secondary">
                      ({job.userEmail})
                    </span>
                  </div>
                  <div className="text-xs text-ink-secondary">
                    Status: {job.status} · Stage: {job.stage} · Attempt #{job.attemptCount} (
                    {job.progressPercent}%)
                  </div>
                  {job.errorMessage ? (
                    <div className="text-xs text-destructive">
                      {job.errorCode ?? "ERROR"}: {job.errorMessage}
                    </div>
                  ) : null}
                </div>
                {job.status === "FAILED" && job.judgmentStatus === "FAILED" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={retryMutation.isPending}
                    onClick={() => void handleRetry(job.id)}
                  >
                    <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Retry Job</span>
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
