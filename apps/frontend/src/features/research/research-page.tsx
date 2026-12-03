import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useJudgmentsQuery } from "@/features/judgments/judgments.api";
import { PassageViewerPane } from "@/features/research/passage-viewer-pane";
import { RagChatPane } from "@/features/research/rag-chat-pane";
import {
  type SearchFilterParams,
  useAskResearchMutation,
  useChatSessionDetailQuery,
  useChatSessionsQuery,
  useDeleteChatSessionMutation,
  useHybridSearchMutation,
} from "@/features/research/research.api";
import type {
  ChatMessageDto,
  MessageCitationDto,
  SearchPassageHitDto,
} from "@/features/research/research.schemas";
import { useWorkspacesQuery } from "@/features/workspaces/workspaces.api";
import { ApiError } from "@/lib/api-client";

export function ResearchPage() {
  const [searchParams] = useSearchParams();
  const initialWorkspaceId = searchParams.get("workspaceId") ?? "";

  const [queryText, setQueryText] = useState("");
  const [mode, setMode] = useState<"hybrid" | "semantic" | "keyword">("hybrid");
  const [workspaceId, setWorkspaceId] = useState(initialWorkspaceId);
  const [judgmentIdFilter, setJudgmentIdFilter] = useState("");
  const [courtName, setCourtName] = useState("");
  const [yearInput, setYearInput] = useState("");
  const [statute, setStatute] = useState("");

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [passages, setPassages] = useState<SearchPassageHitDto[]>([]);
  const [ephemeralMessages, setEphemeralMessages] = useState<ChatMessageDto[]>([]);
  const [highlightedChunkId, setHighlightedChunkId] = useState<string | null>(null);
  const [activeJudgmentId, setActiveJudgmentId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const workspacesQuery = useWorkspacesQuery();
  const judgmentsQuery = useJudgmentsQuery(1, 100);
  const sessionsQuery = useChatSessionsQuery();
  const sessionDetailQuery = useChatSessionDetailQuery(activeSessionId);

  const searchMutation = useHybridSearchMutation();
  const askMutation = useAskResearchMutation();
  const deleteSessionMutation = useDeleteChatSessionMutation();

  useEffect(() => {
    if (sessionDetailQuery.data && activeSessionId) {
      setEphemeralMessages(sessionDetailQuery.data.messages);
      if (sessionDetailQuery.data.citedPassages.length > 0) {
        setPassages(sessionDetailQuery.data.citedPassages);
      }
    }
  }, [activeSessionId, sessionDetailQuery.data]);

  const filters = useMemo<SearchFilterParams>(() => {
    const parsedYear = Number.parseInt(yearInput.trim(), 10);
    return {
      mode,
      ...(workspaceId ? { workspaceId } : {}),
      ...(judgmentIdFilter ? { judgmentIds: [judgmentIdFilter] } : {}),
      ...(courtName.trim() ? { courtName: courtName.trim() } : {}),
      ...(Number.isFinite(parsedYear) && parsedYear >= 1947 ? { year: parsedYear } : {}),
      ...(statute.trim() ? { statute: statute.trim() } : {}),
    };
  }, [courtName, judgmentIdFilter, mode, statute, workspaceId, yearInput]);

  const handleRunSearch = useCallback(async () => {
    setErrorMessage(null);
    try {
      const result = await searchMutation.mutateAsync({ query: queryText.trim(), ...filters });
      setPassages(result.items);
      if (result.items[0]) {
        setHighlightedChunkId(result.items[0].chunkId);
        setActiveJudgmentId(result.items[0].judgmentId);
      }
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : "Hybrid search request failed.");
    }
  }, [filters, queryText, searchMutation]);

  const handleAskQuestion = useCallback(async () => {
    setErrorMessage(null);
    const trimmed = queryText.trim();
    try {
      const result = await askMutation.mutateAsync({
        question: trimmed,
        ...(activeSessionId ? { chatSessionId: activeSessionId } : {}),
        ...filters,
      });
      setActiveSessionId(result.sessionId);
      setPassages(result.retrievedChunks);
      if (result.citations[0]?.chunkId && result.citations[0]?.judgmentId) {
        setHighlightedChunkId(result.citations[0].chunkId);
        setActiveJudgmentId(result.citations[0].judgmentId);
      } else if (result.retrievedChunks[0]) {
        setHighlightedChunkId(result.retrievedChunks[0].chunkId);
        setActiveJudgmentId(result.retrievedChunks[0].judgmentId);
      }
      setEphemeralMessages((prev) => [
        ...prev,
        {
          id: `${result.messageId}-user`,
          sessionId: result.sessionId,
          role: "USER",
          content: trimmed,
          provider: null,
          model: null,
          verificationStatus: null,
          citations: [],
          createdAt: new Date().toISOString(),
        },
        {
          id: result.messageId,
          sessionId: result.sessionId,
          role: "ASSISTANT",
          content: result.answer,
          provider: result.provider,
          model: result.model,
          verificationStatus: result.verificationStatus,
          citations: result.citations,
          createdAt: new Date().toISOString(),
        },
      ]);
      setQueryText("");
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : "Legal Q&A request failed.");
    }
  }, [activeSessionId, askMutation, filters, queryText]);

  const handleClickCitation = useCallback((cit: MessageCitationDto) => {
    if (cit.chunkId && cit.judgmentId) {
      setHighlightedChunkId(cit.chunkId);
      setActiveJudgmentId(cit.judgmentId);
    }
  }, []);

  const handleSelectChunk = useCallback((chunkId: string, judgmentId: string) => {
    setHighlightedChunkId(chunkId);
    setActiveJudgmentId(judgmentId);
  }, []);

  const handleSelectSession = useCallback((sessionId: string | null) => {
    setActiveSessionId(sessionId);
    setErrorMessage(null);
    if (!sessionId) {
      setEphemeralMessages([]);
      setPassages([]);
      setHighlightedChunkId(null);
    }
  }, []);

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      await deleteSessionMutation.mutateAsync(sessionId);
      handleSelectSession(null);
    },
    [deleteSessionMutation, handleSelectSession],
  );

  return (
    <section aria-labelledby="research-heading" className="space-y-4">
      <div className="space-y-1">
        <h1 id="research-heading" className="text-xl font-semibold tracking-tight text-ink">
          Legal Research &amp; Grounded Q&amp;A
        </h1>
        <p className="text-sm text-ink-secondary">
          Hybrid semantic + statutory FTS retrieval scoped strictly to your private court corpus.
        </p>
      </div>

      <Card className="bg-surface">
        <CardContent className="grid gap-3 pt-4 sm:grid-cols-2 lg:grid-cols-6">
          <div className="space-y-1">
            <Label htmlFor="filter-mode">Mode</Label>
            <select
              id="filter-mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as "hybrid" | "semantic" | "keyword")}
              className="h-9 w-full rounded-md border border-border bg-canvas px-2 text-xs text-ink"
            >
              <option value="hybrid">Hybrid (RRF)</option>
              <option value="semantic">Semantic Vector</option>
              <option value="keyword">Keyword / Citation</option>
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="filter-workspace">Workspace</Label>
            <select
              id="filter-workspace"
              value={workspaceId}
              onChange={(e) => setWorkspaceId(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-canvas px-2 text-xs text-ink"
            >
              <option value="">All Private Judgments</option>
              {(workspacesQuery.data?.items ?? []).map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="filter-judgment">Judgment</Label>
            <select
              id="filter-judgment"
              value={judgmentIdFilter}
              onChange={(e) => setJudgmentIdFilter(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-canvas px-2 text-xs text-ink"
            >
              <option value="">Any Ready Judgment</option>
              {(judgmentsQuery.data?.items ?? [])
                .filter((j) => j.status === "COMPLETED")
                .map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.caseTitle ?? j.originalFilename}
                  </option>
                ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="filter-court">Court</Label>
            <Input
              id="filter-court"
              placeholder="e.g. Supreme Court"
              value={courtName}
              onChange={(e) => setCourtName(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="filter-year">Year</Label>
            <Input
              id="filter-year"
              placeholder="e.g. 2024"
              value={yearInput}
              onChange={(e) => setYearInput(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="filter-statute">Statute</Label>
            <Input
              id="filter-statute"
              placeholder="e.g. Section 302 IPC"
              value={statute}
              onChange={(e) => setStatute(e.target.value)}
            />
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-12">
        <div className="lg:col-span-6">
          <RagChatPane
            queryText={queryText}
            onQueryChange={setQueryText}
            onRunSearch={handleRunSearch}
            onAskQuestion={handleAskQuestion}
            isSearching={searchMutation.isPending}
            isAsking={askMutation.isPending}
            errorMessage={errorMessage}
            messages={ephemeralMessages}
            sessions={sessionsQuery.data?.items ?? []}
            activeSessionId={activeSessionId}
            onSelectSession={handleSelectSession}
            onDeleteSession={handleDeleteSession}
            onClickCitation={handleClickCitation}
          />
        </div>
        <div className="lg:col-span-6">
          <PassageViewerPane
            passages={passages}
            highlightedChunkId={highlightedChunkId}
            activeJudgmentId={activeJudgmentId}
            onSelectChunk={handleSelectChunk}
          />
        </div>
      </div>
    </section>
  );
}
