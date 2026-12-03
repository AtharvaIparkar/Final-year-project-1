import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  useAdminUsersQuery,
  useUpdateAdminUserMutation,
} from "@/features/admin/admin.api";
import { ApiError } from "@/lib/api-client";

export interface AdminUsersPanelProps {
  currentUserId: string;
}

export function AdminUsersPanel({ currentUserId }: AdminUsersPanelProps) {
  const [search, setSearch] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const usersQuery = useAdminUsersQuery(search);
  const updateMutation = useUpdateAdminUserMutation();

  const handleUpdate = async (
    userId: string,
    payload: { role?: "USER" | "ADMIN"; isActive?: boolean },
  ) => {
    setErrorMessage(null);
    try {
      await updateMutation.mutateAsync({ userId, ...payload });
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : "Failed to update user.");
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle>User Management</CardTitle>
          <CardDescription>
            Manage account roles and active access. Self-demotion and self-deactivation are blocked.
          </CardDescription>
        </div>
        <Input
          aria-label="Search users by email or name"
          placeholder="Filter by email or name..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="sm:w-64"
        />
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

        {usersQuery.isLoading ? (
          <p className="text-sm text-ink-secondary">Loading users...</p>
        ) : (usersQuery.data?.items ?? []).length === 0 ? (
          <p className="text-sm text-ink-secondary">No users matched the current filter.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {(usersQuery.data?.items ?? []).map((u) => {
              const isSelf = u.id === currentUserId;
              return (
                <li
                  key={u.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 text-sm"
                >
                  <div>
                    <div className="font-medium text-ink">
                      {u.fullName}{" "}
                      <span className="text-xs font-normal text-ink-secondary">({u.email})</span>
                    </div>
                    <div className="text-xs text-ink-secondary">
                      Role: {u.role} · Status: {u.isActive ? "Active" : "Disabled"}
                      {u.judgmentCount !== undefined ? ` · ${u.judgmentCount} judgments` : ""}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={updateMutation.isPending || isSelf}
                      onClick={() =>
                        void handleUpdate(u.id, { role: u.role === "ADMIN" ? "USER" : "ADMIN" })
                      }
                    >
                      {u.role === "ADMIN" ? "Demote to USER" : "Promote to ADMIN"}
                    </Button>
                    <Button
                      size="sm"
                      variant={u.isActive ? "destructive" : "default"}
                      disabled={updateMutation.isPending || isSelf}
                      onClick={() => void handleUpdate(u.id, { isActive: !u.isActive })}
                    >
                      {u.isActive ? "Disable" : "Activate"}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
