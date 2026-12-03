import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ANALYSIS_QUERY_KEYS } from "@/features/analysis/analysis.api";
import {
  exportReportResponseSchema,
  reportListResponseSchema,
} from "@/features/reports/reports.schemas";
import { apiClient } from "@/lib/api-client";

export const REPORTS_QUERY_KEYS = {
  list: ["reports", "list"] as const,
};

export type ExportReportRequest = {
  title: string;
  format: "PDF" | "MARKDOWN";
  workspaceId?: string;
  judgmentIds?: string[];
  summaryJudgmentId?: string;
  chatSessionId?: string;
  customNotes?: string;
  includeCitations?: boolean;
};

export function useReportsQuery() {
  return useQuery({
    queryKey: REPORTS_QUERY_KEYS.list,
    retry: false,
    queryFn: async () => {
      const data = await apiClient.get<unknown>("/reports");
      return reportListResponseSchema.parse(data);
    },
  });
}

export function useExportReportMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: ExportReportRequest) => {
      const data = await apiClient.post<unknown>("/reports/export", params);
      return exportReportResponseSchema.parse(data);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: REPORTS_QUERY_KEYS.list });
      void queryClient.invalidateQueries({ queryKey: ANALYSIS_QUERY_KEYS.dashboard });
    },
  });
}

export function useDeleteReportMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (reportId: string) => {
      await apiClient.delete<unknown>(`/reports/${encodeURIComponent(reportId)}`);
      return reportId;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: REPORTS_QUERY_KEYS.list });
      void queryClient.invalidateQueries({ queryKey: ANALYSIS_QUERY_KEYS.dashboard });
    },
  });
}

export async function downloadAuthorizedReportBlob(reportId: string): Promise<Blob> {
  return apiClient.getBlob(`/reports/${encodeURIComponent(reportId)}/download`);
}
