import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";
import {
  deleteJudgmentResponseSchema,
  isJudgmentStatusActive,
  judgmentDetailResponseSchema,
  judgmentListResponseSchema,
  type JudgmentDetailResponse,
  type JudgmentDto,
  type JudgmentListResponse,
  type JudgmentMetadataFormValues,
  toMetadataPatchPayload,
  updateJudgmentMetadataResponseSchema,
  uploadJudgmentResponseSchema,
} from "@/features/judgments/judgments.schemas";

export const JUDGMENT_QUERY_KEYS = {
  all: ["judgments"] as const,
  list: (page = 1, limit = 20) => ["judgments", "list", { page, limit }] as const,
  detail: (judgmentId: string) => ["judgments", "detail", judgmentId] as const,
};

export const ACTIVE_POLL_INTERVAL_MS = 2_000;

export function hasActiveJudgmentJobs(items: readonly JudgmentDto[]): boolean {
  return items.some((item) => isJudgmentStatusActive(item.status));
}

export async function fetchJudgmentsList(page = 1, limit = 20): Promise<JudgmentListResponse> {
  const payload = await apiClient.get<unknown>(`/judgments?page=${page}&limit=${limit}`);
  return judgmentListResponseSchema.parse(payload);
}

export async function fetchJudgmentDetail(judgmentId: string): Promise<JudgmentDetailResponse> {
  const payload = await apiClient.get<unknown>(`/judgments/${encodeURIComponent(judgmentId)}`);
  return judgmentDetailResponseSchema.parse(payload);
}

export async function fetchAuthorizedJudgmentPdfBlob(judgmentId: string): Promise<Blob> {
  return apiClient.getBlob(`/judgments/${encodeURIComponent(judgmentId)}/file`);
}

export function useJudgmentsQuery(page = 1, limit = 20) {
  return useQuery({
    queryKey: JUDGMENT_QUERY_KEYS.list(page, limit),
    queryFn: () => fetchJudgmentsList(page, limit),
    refetchIntervalInBackground: false,
    refetchInterval: (query) => {
      const items = query.state.data?.items;
      if (!items || items.length === 0) {
        return false;
      }
      return hasActiveJudgmentJobs(items) ? ACTIVE_POLL_INTERVAL_MS : false;
    },
  });
}

export function useJudgmentDetailQuery(judgmentId: string) {
  return useQuery({
    queryKey: JUDGMENT_QUERY_KEYS.detail(judgmentId),
    queryFn: () => fetchJudgmentDetail(judgmentId),
    enabled: Boolean(judgmentId),
    refetchIntervalInBackground: false,
    refetchInterval: (query) => {
      const status = query.state.data?.judgment.status;
      if (!status) {
        return false;
      }
      return isJudgmentStatusActive(status) ? ACTIVE_POLL_INTERVAL_MS : false;
    },
  });
}

export function useUploadJudgmentMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append("file", file, file.name);
      const payload = await apiClient.post<unknown>("/judgments/upload", formData);
      return uploadJudgmentResponseSchema.parse(payload);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: JUDGMENT_QUERY_KEYS.all });
    },
  });
}

export function useRetryJudgmentMutation(judgmentId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      const payload = await apiClient.post<unknown>(
        `/judgments/${encodeURIComponent(judgmentId)}/retry`,
      );
      return uploadJudgmentResponseSchema.parse(payload);
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: JUDGMENT_QUERY_KEYS.all }),
        queryClient.invalidateQueries({ queryKey: JUDGMENT_QUERY_KEYS.detail(judgmentId) }),
      ]);
    },
  });
}

export function useUpdateJudgmentMetadataMutation(judgmentId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (values: JudgmentMetadataFormValues) => {
      const payload = await apiClient.patch<unknown>(
        `/judgments/${encodeURIComponent(judgmentId)}/metadata`,
        toMetadataPatchPayload(values),
      );
      return updateJudgmentMetadataResponseSchema.parse(payload);
    },
    onSuccess: async (result) => {
      queryClient.setQueryData<JudgmentDetailResponse | undefined>(
        JUDGMENT_QUERY_KEYS.detail(judgmentId),
        (prev) => (prev ? { ...prev, judgment: result.judgment } : prev),
      );
      await queryClient.invalidateQueries({ queryKey: JUDGMENT_QUERY_KEYS.all });
    },
  });
}

export function useDeleteJudgmentMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (judgmentId: string) => {
      const payload = await apiClient.delete<unknown>(
        `/judgments/${encodeURIComponent(judgmentId)}`,
      );
      return deleteJudgmentResponseSchema.parse(payload);
    },
    onSuccess: async (result) => {
      queryClient.removeQueries({
        queryKey: JUDGMENT_QUERY_KEYS.detail(result.judgmentId),
      });
      await queryClient.invalidateQueries({ queryKey: JUDGMENT_QUERY_KEYS.all });
    },
  });
}
