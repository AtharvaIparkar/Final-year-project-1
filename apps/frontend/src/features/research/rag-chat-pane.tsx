import { type FormEvent } from "react";
import { MessageSquare, Search, Send, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type {
  ChatMessageDto,
  MessageCitationDto,
} from "@/features/research/research.schemas";
import { VerificationStatusBadge } from "@/features/research/verification-badge";

export interface ChatSessionSummary {
  id: string;
  title: string;
  messageCount: number;
}

export interface RagChatPaneProps {
  queryText: string;
  onQueryChange: (next: string) => void;
  onRunSearch: () => void;
  onAskQuestion: () => void;
  isSearching: boolean;
  isAsking: boolean;
  errorMessage: string | null;
  messages: ChatMessageDto[];
  sessions: ChatSessionSummary[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string | null) => void;
  onDeleteSession: (sessionId: string) => void;
  onClickCitation: (citation: MessageCitationDto) => void;
}

export function RagChatPane({
  queryText,
  onQueryChange,
  onRunSearch,
  onAskQuestion,
  isSearching,
  isAsking,
  errorMessage,
  messages,
  sessions,
  activeSessionId,
  onSelectSession,
  onDeleteSession,
  onClickCitation,
}: RagChatPaneProps) {
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!queryText.trim() || isSearching || isAsking) {
      return;
    }
    onAskQuestion();
  };

  return (
    <Card className="flex flex-col">
      <CardHeader className="border-b border-border pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2">
              <MessageSquare className="h-4 w-4 text-accent" aria-hidden="true" />
              <span>Hybrid Search &amp; Grounded Q&amp;A</span>
            </CardTitle>
            <CardDescription>
              Every answer cites retrieved passages verified deterministically on the server.
            </CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={() => onSelectSession(null)}>
            New Chat
          </Button>
        </div>

        {sessions.length > 0 ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <label htmlFor="chat-session-select" className="text-xs text-ink-secondary">
              History:
            </label>
            <select
              id="chat-session-select"
              value={activeSessionId ?? ""}
              onChange={(e) => onSelectSession(e.target.value || null)}
              className="h-8 max-w-full flex-1 rounded-md border border-border bg-canvas px-2 text-xs text-ink"
            >
              <option value="">Current / New Session</option>
              {sessions.map((sess) => (
                <option key={sess.id} value={sess.id}>
                  {sess.title} ({sess.messageCount} msgs)
                </option>
              ))}
            </select>
            {activeSessionId ? (
              <Button
                variant="ghost"
                size="icon"
                aria-label="Delete chat session"
                onClick={() => onDeleteSession(activeSessionId)}
              >
                <Trash2 className="h-3.5 w-3.5 text-destructive" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        ) : null}
      </CardHeader>

      <CardContent className="flex flex-1 flex-col gap-4 pt-4">
        <div className="max-h-[26rem] flex-1 space-y-3 overflow-y-auto">
          {messages.length === 0 ? (
            <p className="py-8 text-center text-xs text-ink-secondary">
              Search passages or ask a legal question grounded strictly in your private judgments.
            </p>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className={`rounded-md border p-3 text-sm ${
                  msg.role === "USER"
                    ? "border-border bg-surface text-ink"
                    : "border-border bg-canvas text-ink"
                }`}
              >
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-ink-secondary">
                    {msg.role === "USER" ? "Counsel Query" : "Grounded Answer"}
                  </span>
                  <div className="flex items-center gap-2">
                    {msg.provider && msg.model ? (
                      <span className="text-[11px] text-ink-muted">
                        {msg.provider}/{msg.model}
                      </span>
                    ) : null}
                    {msg.verificationStatus ? (
                      <VerificationStatusBadge status={msg.verificationStatus} />
                    ) : null}
                  </div>
                </div>

                <p className="whitespace-pre-wrap leading-relaxed text-ink">{msg.content}</p>

                {msg.citations.length > 0 ? (
                  <div className="mt-3 flex flex-wrap gap-1.5 border-t border-border pt-2">
                    {msg.citations.map((cit, idx) => (
                      <button
                        key={cit.id ?? `${msg.id}-${cit.citedChunkRef}-${cit.quotedText.slice(0, 16)}`}
                        type="button"
                        onClick={() => onClickCitation(cit)}
                        disabled={!cit.chunkId}
                        className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs ${
                          cit.verified
                            ? "border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100"
                            : "border-red-200 bg-red-50 text-destructive"
                        }`}
                        title={cit.quotedText || cit.verificationReason || "Citation"}
                      >
                        <span>
                          [{idx + 1}] {cit.verified ? "Verified" : "Unverified"}
                          {cit.pageStart !== null ? ` p.${cit.pageStart}` : ""}
                          {cit.paragraphStart !== null ? ` ¶${cit.paragraphStart}` : ""}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ))
          )}
        </div>

        {errorMessage ? (
          <div
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive"
          >
            {errorMessage}
          </div>
        ) : null}

        <form onSubmit={handleSubmit} className="space-y-2 border-t border-border pt-3">
          <label htmlFor="research-query-input" className="sr-only">
            Legal search query or question
          </label>
          <Input
            id="research-query-input"
            value={queryText}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="Ask a question or search (e.g. Section 302 IPC intention proof, 2024 INSC 777)..."
            disabled={isSearching || isAsking}
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!queryText.trim() || isSearching || isAsking}
              onClick={() => {
                if (queryText.trim()) {
                  onRunSearch();
                }
              }}
            >
              <Search className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{isSearching ? "Searching..." : "Search Passages"}</span>
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={!queryText.trim() || isSearching || isAsking}
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{isAsking ? "Answering..." : "Ask Legal AI"}</span>
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
