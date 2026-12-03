import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  adminAuditLogsListResponseSchema,
  adminJobsListResponseSchema,
  adminProvidersHealthResponseSchema,
  adminRetryJobResponseSchema,
  adminUpdateUserResponseSchema,
  adminUsersListResponseSchema,
} from "@/features/admin/admin.schemas";
import { apiClient } from "@/lib/api-client";

export const ADMIN_QUERY_KEYS = {
  users: (search: string) => ["admin", "users", search] as const,
  jobs: (statusFilter: string) => ["admin", "jobs", statusFilter] as const,
  auditLogs: (actionFilter: string) => ["admin", "audit-logs", actionFilter] as const,
  health: ["admin", "providers", "health"] as const,
};

export function useAdminUsersQuery(search = "", enabled = true) {
  return useQuery({
    queryKey: ADMIN_QUERY_KEYS.users(search),
    enabled,
    retry: false,
    queryFn: async () => {
      const qs = new URLSearchParams({ page: "1", limit: "50" });
      if (search.trim()) {
        qs.set("search", search.trim());
      }
      const data = await apiClient.get<unknown>(`/admin/users?${qs.toString()}`);
      return adminUsersListResponseSchema.parse(data);
    },
  });
}

export function useUpdateAdminUserMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { userId: string; role?: "USER" | "ADMIN"; isActive?: boolean }) => {
      const data = await apiClient.patch<unknown>(
        `/admin/users/${encodeURIComponent(params.userId)}`,
        {
          ...(params.role !== undefined ? { role: params.role } : {}),
          ...(params.isActive !== undefined ? { isActive: params.isActive } : {}),
        },
      );
      return adminUpdateUserResponseSchema.parse(data);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["admin", "users"] });
      void queryClient.invalidateQueries({ queryKey: ["admin", "audit-logs"] });
    },
  });
}

export function useAdminJobsQuery(statusFilter = "", enabled = true) {
  return useQuery({
    queryKey: ADMIN_QUERY_KEYS.jobs(statusFilter),
    enabled,
    retry: false,
    queryFn: async () => {
      const qs = new URLSearchParams({ page: "1", limit: "50" });
      if (statusFilter) {
        qs.set("status", statusFilter);
      }
      const data = await apiClient.get<unknown>(`/admin/jobs?${qs.toString()}`);
      return adminJobsListResponseSchema.parse(data);
    },
  });
}

export function useRetryAdminJobMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (jobId: string) => {
      const data = await apiClient.post<unknown>(
        `/admin/jobs/${encodeURIComponent(jobId)}/retry`,
        {},
      );
      return adminRetryJobResponseSchema.parse(data);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["admin", "jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["admin", "audit-logs"] });
    },
  });
}

export function useAdminAuditLogsQuery(actionFilter = "", enabled = true) {
  return useQuery({
    queryKey: ADMIN_QUERY_KEYS.auditLogs(actionFilter),
    enabled,
    retry: false,
    queryFn: async () => {
      const qs = new URLSearchParams({ page: "1", limit: "30" });
      if (actionFilter.trim()) {
        qs.set("action", actionFilter.trim());
      }
      const data = await apiClient.get<unknown>(`/admin/audit-logs?${qs.toString()}`);
      return adminAuditLogsListResponseSchema.parse(data);
    },
  });
}

export function useAdminProvidersHealthQuery(enabled = true) {
  return useQuery({
    queryKey: ADMIN_QUERY_KEYS.health,
    enabled,
    retry: false,
    queryFn: async () => {
      const data = await apiClient.get<unknown>("/admin/providers/health");
      return adminProvidersHealthResponseSchema.parse(data);
    },
  });
}
