import "@testing-library/jest-dom/vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "@/components/layout/app-shell";
import { AuthProvider } from "@/features/auth/auth-context";
import { ResearchPage } from "@/features/research/research-page";
import { WorkspacesPage } from "@/features/workspaces/workspaces-page";
import { clearAccessToken } from "@/lib/api-client";
import { createAppQueryClient } from "@/lib/query-client";

const USER_UUID = "11111111-1111-4111-8111-111111111111";
const WORKSPACE_UUID = "44444444-4444-4444-8444-444444444444";
const JUDGMENT_UUID = "22222222-2222-4222-8222-222222222222";
const CHUNK_UUID = "55555555-5555-4555-8555-555555555555";
const SESSION_UUID = "66666666-6666-4666-8666-666666666666";
const MESSAGE_UUID = "77777777-7777-4777-8777-777777777777";

const MOCK_USER = {
  id: USER_UUID,
  email: "counsel@example.com",
  fullName: "Advocate Meera",
  role: "USER" as const,
  isActive: true,
  createdAt: "2026-12-01T00:00:00.000Z",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderRoutes(initialPath: string) {
  const queryClient = createAppQueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route path="/" element={<AppShell />}>
              <Route path="workspaces" element={<WorkspacesPage />} />
              <Route path="research" element={<ResearchPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  clearAccessToken();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Phase 3 Workspaces, Hybrid Search & Citation Q&A UI", () => {
  it("creates workspace and attaches judgment cleanly", async () => {
    const user = userEvent.setup();
    let workspaces: Array<Record<string, unknown>> = [];
    let attached: Array<Record<string, unknown>> = [];

    const judgment = {
      id: JUDGMENT_UUID,
      visibility: "PRIVATE",
      status: "COMPLETED",
      originalFilename: "ipc_case.pdf",
      mimeType: "application/pdf",
      fileSizeBytes: 1024,
      sha256Checksum: "a".repeat(64),
      pageCount: 2,
      caseTitle: "State v. Synthetic Appeal",
      courtName: "Supreme Court of India",
      caseNumber: "Criminal Appeal No. 1 of 2024",
      judgmentDate: "2024-03-15",
      neutralCitation: "2024 INSC 1",
      embeddingProvider: "gemini",
      embeddingModel: "gemini-embedding-001",
      embeddingModelVersion: "001",
      embeddingDimensions: 768,
      errorCode: null,
      errorMessage: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) return jsonResponse({ accessToken: "p3-jwt" });
        if (url.endsWith("/auth/me")) return jsonResponse({ user: MOCK_USER });
        if (url.includes("/judgments?")) {
          return jsonResponse({ items: [judgment], total: 1, page: 1, limit: 100 });
        }
        if (url.endsWith("/workspaces") && (!init?.method || init.method === "GET")) {
          return jsonResponse({ items: workspaces, total: workspaces.length });
        }
        if (url.endsWith("/workspaces") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { name: string; description: string | null };
          const ws = {
            id: WORKSPACE_UUID,
            name: body.name,
            description: body.description,
            judgmentCount: 0,
            chatSessionCount: 0,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          };
          workspaces = [ws];
          return jsonResponse({ workspace: ws }, 201);
        }
        if (url.endsWith(`/workspaces/${WORKSPACE_UUID}/judgments`) && init?.method === "POST") {
          attached = [
            {
              id: JUDGMENT_UUID,
              status: "COMPLETED",
              originalFilename: "ipc_case.pdf",
              caseTitle: "State v. Synthetic Appeal",
              courtName: "Supreme Court of India",
              caseNumber: "Criminal Appeal No. 1 of 2024",
              neutralCitation: "2024 INSC 1",
              judgmentDate: "2024-03-15",
              pageCount: 2,
              addedAt: "2026-12-01T00:00:00.000Z",
            },
          ];
          return jsonResponse({ attached: true, workspaceId: WORKSPACE_UUID, judgmentId: JUDGMENT_UUID });
        }
        if (url.endsWith(`/workspaces/${WORKSPACE_UUID}`)) {
          return jsonResponse({
            workspace: workspaces[0],
            judgments: attached,
          });
        }
        throw new Error(`Unexpected fetch ${url}`);
      }),
    );

    renderRoutes("/workspaces");
    expect(await screen.findByText("No workspaces created yet.")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Workspace Name"), "Murder Appeals");
    await user.click(screen.getByRole("button", { name: "Create Workspace" }));

    expect(await screen.findByRole("link", { name: "Open in Research" })).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Attach judgment to workspace"), JUDGMENT_UUID);
    await user.click(screen.getByRole("button", { name: "Attach Judgment" }));

    expect(await screen.findByRole("link", { name: "State v. Synthetic Appeal" })).toBeInTheDocument();
  });

  it("runs hybrid search, asks grounded Q&A with clickable verified citation highlight, and renders explicit 402 provider error", async () => {
    const user = userEvent.setup();
    let failQa = false;

    const passageHit = {
      chunkId: CHUNK_UUID,
      judgmentId: JUDGMENT_UUID,
      chunkIndex: 0,
      content: "Section 302 IPC applies when intention to cause death is proved beyond reasonable doubt.",
      sectionLabel: "ANALYSIS",
      pageStart: 4,
      pageEnd: 4,
      paragraphStart: 12,
      paragraphEnd: 12,
      caseTitle: "State v. Synthetic Appeal",
      courtName: "Supreme Court of India",
      caseNumber: "Criminal Appeal No. 1 of 2024",
      neutralCitation: "2024 INSC 1",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) return jsonResponse({ accessToken: "p3-jwt" });
        if (url.endsWith("/auth/me")) return jsonResponse({ user: MOCK_USER });
        if (url.endsWith("/workspaces")) return jsonResponse({ items: [], total: 0 });
        if (url.includes("/judgments?")) return jsonResponse({ items: [], total: 0, page: 1, limit: 100 });
        if (url.endsWith("/chats")) return jsonResponse({ items: [], total: 0 });
        if (url.endsWith(`/chats/${SESSION_UUID}`)) {
          return jsonResponse({
            session: {
              id: SESSION_UUID,
              workspaceId: null,
              title: "Section 302 IPC intention proof",
              messageCount: 2,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
            messages: [
              {
                id: `${MESSAGE_UUID}-user`,
                sessionId: SESSION_UUID,
                role: "USER",
                content: "Section 302 IPC intention proof",
                provider: null,
                model: null,
                verificationStatus: null,
                citations: [],
                createdAt: "2026-12-01T00:00:00.000Z",
              },
              {
                id: MESSAGE_UUID,
                sessionId: SESSION_UUID,
                role: "ASSISTANT",
                content: `Intention must be proved beyond reasonable doubt [chunk:${CHUNK_UUID}].`,
                provider: "gemini",
                model: "gemini-2.0-flash",
                verificationStatus: "VERIFIED",
                citations: [
                  {
                    chunkId: CHUNK_UUID,
                    judgmentId: JUDGMENT_UUID,
                    citedChunkRef: CHUNK_UUID,
                    quotedText: "Section 302 IPC applies when intention to cause death is proved",
                    claim: "Intention element",
                    verified: true,
                    verificationReason: "EXACT_SUBSTRING",
                    similarityScore: 1,
                    pageStart: 4,
                    pageEnd: 4,
                    paragraphStart: 12,
                    paragraphEnd: 12,
                  },
                ],
                createdAt: "2026-12-01T00:00:00.000Z",
              },
            ],
            citedPassages: [passageHit],
          });
        }
        if (url.endsWith("/search/hybrid")) {
          const body = JSON.parse(String(init?.body)) as { courtName?: string };
          expect(body.courtName).toBe("Supreme Court");
          return jsonResponse({
            items: [passageHit],
            total: 1,
            mode: "hybrid",
            rrfK: 60,
          });
        }
        if (url.endsWith("/research/ask")) {
          if (failQa) {
            return jsonResponse(
              {
                error: {
                  code: "PROVIDER_QUOTA_EXCEEDED",
                  message: "Gemini free-tier quota limit reached",
                },
              },
              402,
            );
          }
          return jsonResponse({
            sessionId: SESSION_UUID,
            messageId: MESSAGE_UUID,
            answer: `Intention must be proved beyond reasonable doubt [chunk:${CHUNK_UUID}].`,
            citations: [
              {
                chunkId: CHUNK_UUID,
                judgmentId: JUDGMENT_UUID,
                citedChunkRef: CHUNK_UUID,
                quotedText: "Section 302 IPC applies when intention to cause death is proved",
                claim: "Intention element",
                verified: true,
                verificationReason: "EXACT_SUBSTRING",
                similarityScore: 1,
                pageStart: 4,
                pageEnd: 4,
                paragraphStart: 12,
                paragraphEnd: 12,
              },
            ],
            verificationStatus: "VERIFIED",
            unverifiedClaimsDetected: false,
            provider: "gemini",
            model: "gemini-2.0-flash",
            retrievedChunks: [passageHit],
          });
        }
        throw new Error(`Unexpected fetch ${url}`);
      }),
    );

    renderRoutes("/research");

    await user.type(screen.getByLabelText("Court"), "Supreme Court");
    await user.type(
      screen.getByLabelText("Legal search query or question"),
      "Section 302 IPC intention proof",
    );
    await user.click(screen.getByRole("button", { name: "Search Passages" }));

    expect(
      await screen.findByText(/Section 302 IPC applies when intention to cause death/),
    ).toBeInTheDocument();

    // Ask AI -> renders Citations Verified + clickable citation badge highlighting passage
    await user.click(screen.getByRole("button", { name: "Ask Legal AI" }));
    expect(await screen.findByText("Citations Verified")).toBeInTheDocument();

    const citeButton = await screen.findByRole("button", { name: /Verified p\.4/i });
    await user.click(citeButton);
    const highlightedArticle = screen
      .getByText(/Section 302 IPC applies when intention to cause death/)
      .closest("article");
    expect(highlightedArticle).toHaveAttribute("data-highlighted", "true");

    // Provider 402 surfaces explicitly without hidden errors
    failQa = true;
    await user.type(screen.getByLabelText("Legal search query or question"), "Next question");
    await user.click(screen.getByRole("button", { name: "Ask Legal AI" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Gemini free-tier quota limit reached");
    });
  });
});
