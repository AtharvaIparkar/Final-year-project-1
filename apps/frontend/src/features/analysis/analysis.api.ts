import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";
import {
  compareJudgmentsResponseSchema,
  dashboardSummaryResponseSchema,
  judgmentEntitiesResponseSchema,
  judgmentSummaryResponseSchema,
  judgmentTimelineResponseSchema,
} from "@/features/analysis/analysis.schemas";

export const ANALYSIS_QUERY_KEYS = {
  dashboard: ["dashboard", "summary"] as const,
  summary: (judgmentId: string) => ["analysis", "summary", judgmentId] as const,
  entities: (judgmentId: string) => ["analysis", "entities", judgmentId] as const,
  timeline: (judgmentId: string) => ["analysis", "timeline", judgmentId] as const,
};

export function useDashboardSummaryQuery() {
  return useQuery({
    queryKey: ANALYSIS_QUERY_KEYS.dashboard,
    retry: false,
    queryFn: async () => {
      const data = await apiClient.get<unknown>("/dashboard/summary");
      return dashboardSummaryResponseSchema.parse(data);
    },
  });
}

export function useJudgmentSummaryQuery(judgmentId: string, enabled: boolean) {
  return useQuery({
    queryKey: ANALYSIS_QUERY_KEYS.summary(judgmentId),
    enabled: Boolean(judgmentId) && enabled,
    retry: false,
    queryFn: async () => {
      const data = await apiClient.get<unknown>(`/judgments/${encodeURIComponent(judgmentId)}/summary`);
      return judgmentSummaryResponseSchema.parse(data);
    },
  });
}

export function useSummarizeJudgmentMutation(judgmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (forceRefresh: boolean) => {
      const data = await apiClient.post<unknown>(
        `/judgments/${encodeURIComponent(judgmentId)}/summarize`,
        { forceRefresh },
      );
      return judgmentSummaryResponseSchema.parse(data);
    },
    onSuccess: (result) => {
      queryClient.setQueryData(ANALYSIS_QUERY_KEYS.summary(judgmentId), result);
      void queryClient.invalidateQueries({ queryKey: ANALYSIS_QUERY_KEYS.dashboard });
    },
  });
}

export function useCompareJudgmentsMutation() {
  return useMutation({
    mutationFn: async (params: { judgmentIds: string[]; focusQuestion?: string }) => {
      const data = await apiClient.post<unknown>("/judgments/compare", params);
      return compareJudgmentsResponseSchema.parse(data);
    },
  });
}

export function useJudgmentEntitiesQuery(judgmentId: string, enabled: boolean) {
  return useQuery({
    queryKey: ANALYSIS_QUERY_KEYS.entities(judgmentId),
    enabled: Boolean(judgmentId) && enabled,
    retry: false,
    queryFn: async () => {
      const data = await apiClient.get<unknown>(`/judgments/${encodeURIComponent(judgmentId)}/entities`);
      return judgmentEntitiesResponseSchema.parse(data);
    },
  });
}

export function useJudgmentTimelineQuery(judgmentId: string, enabled: boolean) {
  return useQuery({
    queryKey: ANALYSIS_QUERY_KEYS.timeline(judgmentId),
    enabled: Boolean(judgmentId) && enabled,
    retry: false,
    queryFn: async () => {
      const data = await apiClient.get<unknown>(`/judgments/${encodeURIComponent(judgmentId)}/timeline`);
      return judgmentTimelineResponseSchema.parse(data);
    },
  });
}

export function useRefreshEntitiesTimelineMutation(judgmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const entData = await apiClient.get<unknown>(
        `/judgments/${encodeURIComponent(judgmentId)}/entities?refresh=true`,
      );
      return judgmentEntitiesResponseSchema.parse(entData);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ANALYSIS_QUERY_KEYS.entities(judgmentId) });
      void queryClient.invalidateQueries({ queryKey: ANALYSIS_QUERY_KEYS.timeline(judgmentId) });
    },
  });
}
