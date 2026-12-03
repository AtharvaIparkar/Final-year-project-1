import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { FolderKanban, Plus, Search, Trash2 } from "lucide-react";
import { useForm } from "react-hook-form";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useJudgmentsQuery } from "@/features/judgments/judgments.api";
import { JudgmentStatusBadge } from "@/features/judgments/judgment-status-badge";
import {
  useAttachJudgmentMutation,
  useCreateWorkspaceMutation,
  useDeleteWorkspaceMutation,
  useDetachJudgmentMutation,
  useWorkspaceDetailQuery,
  useWorkspacesQuery,
} from "@/features/workspaces/workspaces.api";
import {
  createWorkspaceFormSchema,
  type CreateWorkspaceFormValues,
} from "@/features/workspaces/workspaces.schemas";
import { ApiError } from "@/lib/api-client";

export function WorkspacesPage() {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedJudgmentId, setSelectedJudgmentId] = useState("");
  const workspacesQuery = useWorkspacesQuery();
  const detailQuery = useWorkspaceDetailQuery(selectedId);
  const judgmentsQuery = useJudgmentsQuery(1, 100);

  const createMutation = useCreateWorkspaceMutation();
  const deleteMutation = useDeleteWorkspaceMutation();
  const attachMutation = useAttachJudgmentMutation(selectedId ?? "");
  const detachMutation = useDetachJudgmentMutation(selectedId ?? "");

  const form = useForm<CreateWorkspaceFormValues>({
    resolver: zodResolver(createWorkspaceFormSchema),
    defaultValues: { name: "", description: "" },
  });

  const handleCreate = async (values: CreateWorkspaceFormValues) => {
    try {
      const res = await createMutation.mutateAsync(values);
      form.reset({ name: "", description: "" });
      setSelectedId(res.workspace.id);
      toast.success("Workspace created.");
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : "Failed to create workspace.");
    }
  };

  const handleAttach = async () => {
    if (!selectedId || !selectedJudgmentId) {
      return;
    }
    try {
      await attachMutation.mutateAsync(selectedJudgmentId);
      setSelectedJudgmentId("");
      toast.success("Judgment attached to workspace.");
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : "Failed to attach judgment.");
    }
  };

  const workspaces = workspacesQuery.data?.items ?? [];
  const attachedIds = new Set((detailQuery.data?.judgments ?? []).map((j) => j.id));
  const attachableJudgments = (judgmentsQuery.data?.items ?? []).filter(
    (j) => !attachedIds.has(j.id),
  );

  return (
    <section aria-labelledby="workspaces-heading" className="space-y-6">
      <div className="space-y-1">
        <h1 id="workspaces-heading" className="text-xl font-semibold tracking-tight text-ink">
          Research Workspaces
        </h1>
        <p className="text-sm text-ink-secondary">
          Group uploaded court judgments into matter folders for scoped hybrid search and Q&amp;A.
        </p>
      </div>

      <Card className="bg-surface">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Plus className="h-4 w-4 text-accent" aria-hidden="true" />
            <span>Create Research Workspace</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={form.handleSubmit(handleCreate)} className="grid gap-3 md:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="ws-name">Workspace Name</Label>
              <Input id="ws-name" placeholder="e.g. IPC 302 Precedents" {...form.register("name")} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ws-desc">Description</Label>
              <Input id="ws-desc" placeholder="Optional scope notes" {...form.register("description")} />
            </div>
            <div className="flex items-end">
              <Button type="submit" disabled={createMutation.isPending} className="w-full md:w-auto">
                {createMutation.isPending ? "Creating..." : "Create Workspace"}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-12">
        <Card className="lg:col-span-5">
          <CardHeader>
            <CardTitle>Your Workspaces</CardTitle>
            <CardDescription>{workspaces.length} saved matters</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {workspaces.length === 0 ? (
              <p className="text-xs text-ink-secondary">No workspaces created yet.</p>
            ) : (
              workspaces.map((ws) => (
                <div
                  key={ws.id}
                  className={`flex items-center justify-between rounded-md border p-3 ${
                    selectedId === ws.id ? "border-accent bg-surface" : "border-border bg-canvas"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedId(ws.id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <p className="truncate text-sm font-medium text-ink">{ws.name}</p>
                    <p className="text-xs text-ink-secondary">
                      {ws.judgmentCount} judgments · {ws.chatSessionCount} chats
                    </p>
                  </button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete workspace ${ws.name}`}
                    onClick={async () => {
                      await deleteMutation.mutateAsync(ws.id);
                      if (selectedId === ws.id) setSelectedId(null);
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-destructive" aria-hidden="true" />
                  </Button>
                </div>
              ))
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-7">
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2">
                <FolderKanban className="h-4 w-4 text-accent" aria-hidden="true" />
                <span>{detailQuery.data?.workspace.name ?? "Workspace Documents"}</span>
              </CardTitle>
              <CardDescription>
                {detailQuery.data?.workspace.description || "Select a workspace to manage attached judgments."}
              </CardDescription>
            </div>
            {selectedId ? (
              <Link
                to={`/research?workspaceId=${encodeURIComponent(selectedId)}`}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:bg-accent-hover"
              >
                <Search className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Open in Research</span>
              </Link>
            ) : null}
          </CardHeader>
          <CardContent className="space-y-4">
            {selectedId && detailQuery.data ? (
              <>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <label htmlFor="attach-judgment-select" className="sr-only">
                    Attach judgment to workspace
                  </label>
                  <select
                    id="attach-judgment-select"
                    value={selectedJudgmentId}
                    onChange={(e) => setSelectedJudgmentId(e.target.value)}
                    className="h-9 flex-1 rounded-md border border-border bg-canvas px-3 text-sm text-ink"
                  >
                    <option value="">Select judgment to attach...</option>
                    {attachableJudgments.map((j) => (
                      <option key={j.id} value={j.id}>
                        {j.caseTitle ?? j.originalFilename} ({j.status})
                      </option>
                    ))}
                  </select>
                  <Button
                    size="sm"
                    onClick={handleAttach}
                    disabled={!selectedJudgmentId || attachMutation.isPending}
                  >
                    Attach Judgment
                  </Button>
                </div>

                {detailQuery.data.judgments.length === 0 ? (
                  <p className="text-xs text-ink-secondary">No judgments attached yet.</p>
                ) : (
                  <div className="divide-y divide-border rounded-md border border-border">
                    {detailQuery.data.judgments.map((item) => (
                      <div key={item.id} className="flex items-center justify-between gap-2 p-3">
                        <div className="min-w-0">
                          <Link
                            to={`/judgments/${item.id}`}
                            className="truncate text-sm font-medium text-ink hover:text-accent hover:underline"
                          >
                            {item.caseTitle ?? item.originalFilename}
                          </Link>
                          <div className="mt-0.5 flex items-center gap-2 text-xs text-ink-secondary">
                            <JudgmentStatusBadge status={item.status} />
                            {item.courtName ? <span>{item.courtName}</span> : null}
                          </div>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void detachMutation.mutateAsync(item.id)}
                        >
                          Remove
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <p className="text-xs text-ink-secondary">
                Choose a workspace on the left to attach court judgments or launch scoped Q&amp;A.
              </p>
            )}
          </CardContent>
        </Card>
      </div>
    </section>
  );
}
