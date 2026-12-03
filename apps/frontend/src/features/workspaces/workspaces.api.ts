import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";
import {
  type CreateWorkspaceFormValues,
  workspaceDetailResponseSchema,
  workspaceDtoSchema,
  workspaceListResponseSchema,
} from "@/features/workspaces/workspaces.schemas";
import { z } from "zod";

export const WORKSPACE_QUERY_KEYS = {
  all: ["workspaces"] as const,
  detail: (id: string) => ["workspaces", "detail", id] as const,
};

export function useWorkspacesQuery() {
  return useQuery({
    queryKey: WORKSPACE_QUERY_KEYS.all,
    queryFn: async () => {
      const data = await apiClient.get<unknown>("/workspaces");
      return workspaceListResponseSchema.parse(data);
    },
  });
}

export function useWorkspaceDetailQuery(workspaceId: string | null) {
  return useQuery({
    queryKey: WORKSPACE_QUERY_KEYS.detail(workspaceId ?? ""),
    enabled: Boolean(workspaceId),
    queryFn: async () => {
      const data = await apiClient.get<unknown>(`/workspaces/${encodeURIComponent(workspaceId!)}`);
      return workspaceDetailResponseSchema.parse(data);
    },
  });
}

export function useCreateWorkspaceMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (values: CreateWorkspaceFormValues) => {
      const data = await apiClient.post<unknown>("/workspaces", {
        name: values.name.trim(),
        description: values.description.trim() || null,
      });
      return z.object({ workspace: workspaceDtoSchema }).parse(data);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: WORKSPACE_QUERY_KEYS.all });
    },
  });
}

export function useDeleteWorkspaceMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (workspaceId: string) => {
      await apiClient.delete<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}`);
      return workspaceId;
    },
    onSuccess: async (workspaceId) => {
      queryClient.removeQueries({ queryKey: WORKSPACE_QUERY_KEYS.detail(workspaceId) });
      await queryClient.invalidateQueries({ queryKey: WORKSPACE_QUERY_KEYS.all });
    },
  });
}

export function useAttachJudgmentMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (judgmentId: string) => {
      await apiClient.post<unknown>(
        `/workspaces/${encodeURIComponent(workspaceId)}/judgments`,
        { judgmentId },
      );
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: WORKSPACE_QUERY_KEYS.all }),
        queryClient.invalidateQueries({ queryKey: WORKSPACE_QUERY_KEYS.detail(workspaceId) }),
      ]);
    },
  });
}

export function useDetachJudgmentMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (judgmentId: string) => {
      await apiClient.delete<unknown>(
        `/workspaces/${encodeURIComponent(workspaceId)}/judgments/${encodeURIComponent(judgmentId)}`,
      );
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: WORKSPACE_QUERY_KEYS.all }),
        queryClient.invalidateQueries({ queryKey: WORKSPACE_QUERY_KEYS.detail(workspaceId) }),
      ]);
    },
  });
}
