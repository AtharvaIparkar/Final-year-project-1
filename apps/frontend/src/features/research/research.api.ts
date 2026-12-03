import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";
import {
  askResearchResponseSchema,
  chatSessionDetailResponseSchema,
  chatSessionListResponseSchema,
  hybridSearchResponseSchema,
  judgmentChunksResponseSchema,
} from "@/features/research/research.schemas";

export const RESEARCH_QUERY_KEYS = {
  chats: ["research", "chats"] as const,
  chatDetail: (sessionId: string) => ["research", "chats", sessionId] as const,
  judgmentChunks: (judgmentId: string) => ["judgments", judgmentId, "chunks"] as const,
};

export type SearchFilterParams = {
  mode: "hybrid" | "semantic" | "keyword";
  workspaceId?: string;
  judgmentIds?: string[];
  courtName?: string;
  year?: number;
  judge?: string;
  statute?: string;
};

export function useChatSessionsQuery() {
  return useQuery({
    queryKey: RESEARCH_QUERY_KEYS.chats,
    queryFn: async () => {
      const data = await apiClient.get<unknown>("/chats");
      return chatSessionListResponseSchema.parse(data);
    },
  });
}

export function useChatSessionDetailQuery(sessionId: string | null) {
  return useQuery({
    queryKey: RESEARCH_QUERY_KEYS.chatDetail(sessionId ?? ""),
    enabled: Boolean(sessionId),
    queryFn: async () => {
      const data = await apiClient.get<unknown>(`/chats/${encodeURIComponent(sessionId!)}`);
      return chatSessionDetailResponseSchema.parse(data);
    },
  });
}

export function useJudgmentChunksQuery(judgmentId: string | null) {
  return useQuery({
    queryKey: RESEARCH_QUERY_KEYS.judgmentChunks(judgmentId ?? ""),
    enabled: Boolean(judgmentId),
    queryFn: async () => {
      const data = await apiClient.get<unknown>(
        `/judgments/${encodeURIComponent(judgmentId!)}/chunks?limit=100`,
      );
      return judgmentChunksResponseSchema.parse(data);
    },
  });
}

export function useHybridSearchMutation() {
  return useMutation({
    mutationFn: async (params: { query: string; limit?: number } & SearchFilterParams) => {
      const data = await apiClient.post<unknown>("/search/hybrid", params);
      return hybridSearchResponseSchema.parse(data);
    },
  });
}

export function useAskResearchMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      params: { question: string; chatSessionId?: string } & SearchFilterParams,
    ) => {
      const data = await apiClient.post<unknown>("/research/ask", params);
      return askResearchResponseSchema.parse(data);
    },
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: RESEARCH_QUERY_KEYS.chats });
      void queryClient.invalidateQueries({
        queryKey: RESEARCH_QUERY_KEYS.chatDetail(result.sessionId),
      });
    },
  });
}

export function useDeleteChatSessionMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (sessionId: string) => {
      await apiClient.delete<unknown>(`/chats/${encodeURIComponent(sessionId)}`);
      return sessionId;
    },
    onSuccess: async (sessionId) => {
      queryClient.removeQueries({ queryKey: RESEARCH_QUERY_KEYS.chatDetail(sessionId) });
      await queryClient.invalidateQueries({ queryKey: RESEARCH_QUERY_KEYS.chats });
    },
  });
}
