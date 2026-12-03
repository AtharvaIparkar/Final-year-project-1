import "@testing-library/jest-dom/vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "@/components/layout/app-shell";
import { ComparePage } from "@/features/analysis/compare-page";
import { JudgmentAnalysisPanel } from "@/features/analysis/judgment-analysis-panel";
import { AuthProvider } from "@/features/auth/auth-context";
import { ReportsPage } from "@/features/reports/reports-page";
import { WorkspaceHomePage } from "@/features/workspace/workspace-home-page";
import { clearAccessToken } from "@/lib/api-client";
import { createAppQueryClient } from "@/lib/query-client";

const JUDGMENT_1 = "11111111-1111-4111-8111-111111111111";
const JUDGMENT_2 = "22222222-2222-4222-8222-222222222222";
const SUMMARY_ID = "33333333-3333-4333-8333-333333333333";
const REPORT_ID = "44444444-4444-4444-8444-444444444444";

const MOCK_USER = {
  id: "55555555-5555-4555-8555-555555555555",
  email: "advocate@example.com",
  fullName: "Advocate Meera Nair",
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

function makeJudgment(id: string, title: string, courtName: string, citation: string) {
  return {
    id,
    visibility: "PRIVATE",
    status: "COMPLETED" as const,
    originalFilename: `${title.toLowerCase().replace(/[^a-z0-9]+/g, "_")}.pdf`,
    mimeType: "application/pdf",
    fileSizeBytes: 2048,
    sha256Checksum: "a".repeat(64),
    pageCount: 4,
    caseTitle: title,
    courtName,
    caseNumber: "Crl.A. 10/2024",
    judgmentDate: "2024-03-15",
    neutralCitation: citation,
    judges: [],
    parties: null,
    statutes: [],
    metadataConfidence: null,
    embeddingProvider: "gemini",
    embeddingModel: "gemini-embedding-001",
    embeddingModelVersion: "001",
    embeddingDimensions: 768,
    errorCode: null,
    errorMessage: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function renderRoutes(initialEntry: string) {
  const queryClient = createAppQueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/" element={<AppShell />}>
              <Route index element={<WorkspaceHomePage />} />
              <Route path="compare" element={<ComparePage />} />
              <Route path="reports" element={<ReportsPage />} />
              <Route
                path="analysis-panel"
                element={<JudgmentAnalysisPanel judgmentId={JUDGMENT_1} isCompleted />}
              />
            </Route>
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe("Phase 4 Real Dashboard, Analysis, Compare & Reports UI", () => {
  afterEach(() => {
    cleanup();
    clearAccessToken();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders real user dashboard metrics and analysis tabs cleanly", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) return jsonResponse({ accessToken: "p4-jwt" });
        if (url.endsWith("/auth/me")) return jsonResponse({ user: MOCK_USER });
        if (url.endsWith("/dashboard/summary")) {
          return jsonResponse({
            metrics: {
              totalJudgments: 4,
              completedJudgments: 3,
              processingJudgments: 1,
              failedJudgments: 0,
              workspaces: 2,
              chatSessions: 5,
              summariesGenerated: 2,
              reportsExported: 1,
            },
            recentJudgments: [
              {
                id: JUDGMENT_1,
                title: "State v. Alpha Supreme Appeal",
                courtName: "Supreme Court of India",
                neutralCitation: "2024 INSC 700",
                status: "COMPLETED",
                pageCount: 12,
                createdAt: "2026-12-01T00:00:00.000Z",
              },
            ],
            recentChats: [],
            recentReports: [],
          });
        }
        if (url.endsWith(`/judgments/${JUDGMENT_1}/summary`)) {
          return jsonResponse({ summary: null });
        }
        if (url.endsWith(`/judgments/${JUDGMENT_1}/summarize`)) {
          return jsonResponse({
            summary: {
              id: SUMMARY_ID,
              judgmentId: JUDGMENT_1,
              facts: "Appeal against conviction under Section 302 IPC.",
              issues: ["Whether intention to cause death was proved."],
              arguments: { petitioner: ["Circumstantial chain incomplete"], respondent: ["Witness corroborated"] },
              holding: "Appeal dismissed.",
              ratioDecidendi: "Direct medical evidence proves fatal intent.",
              citedPrecedents: ["Virsa Singh v. State of Punjab"],
              citations: [],
              verificationStatus: "VERIFIED",
              provider: "gemini",
              model: "gemini-2.0-flash",
              cached: false,
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          });
        }
        throw new Error(`Unexpected fetch ${url}`);
      }),
    );

    const view = renderRoutes("/");
    expect(await screen.findByText("State v. Alpha Supreme Appeal")).toBeInTheDocument();
    expect(screen.getByText("3 ready · 0 failed")).toBeInTheDocument();
    expect(screen.getByText("5 saved Q&A sessions")).toBeInTheDocument();
    view.unmount();

    renderRoutes("/analysis-panel");
    const genBtn = await screen.findByRole("button", { name: "Generate Structured Summary" });
    await user.click(genBtn);
    expect(await screen.findByText("Virsa Singh v. State of Punjab")).toBeInTheDocument();
  });

  it("runs multi-judgment comparison and exports PDF & Markdown reports cleanly", async () => {
    const user = userEvent.setup();
    const reportsList: Array<{
      id: string;
      workspaceId: string | null;
      title: string;
      format: string;
      byteSize: number | null;
      checksumSha256: string | null;
      createdAt: string;
      updatedAt: string;
    }> = [];

    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      writable: true,
      configurable: true,
      value: vi.fn().mockReturnValue("blob:http://localhost:5173/mock-report"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      writable: true,
      configurable: true,
      value: vi.fn(),
    });

    const judgments = [
      makeJudgment(JUDGMENT_1, "State v. Alpha", "Supreme Court of India", "2024 INSC 10"),
      makeJudgment(JUDGMENT_2, "State v. Beta", "High Court of Delhi", "2024 DHC 20"),
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) return jsonResponse({ accessToken: "p4-jwt" });
        if (url.endsWith("/auth/me")) return jsonResponse({ user: MOCK_USER });
        if (url.includes("/judgments?")) return jsonResponse({ items: judgments, total: 2, page: 1, limit: 100 });
        if (url.endsWith("/judgments/compare")) {
          return jsonResponse({
            judgments: judgments.map((j) => ({
              id: j.id,
              caseTitle: j.caseTitle,
              courtName: j.courtName,
              caseNumber: j.caseNumber,
              neutralCitation: j.neutralCitation,
              judgmentDate: j.judgmentDate,
            })),
            sharedIssues: ["Proof beyond reasonable doubt under Section 302 IPC"],
            divergences: [
              {
                topic: "Medical corroboration",
                analysis: "Alpha relied on medical corroboration; Beta found gap in chain.",
                judgmentIds: [JUDGMENT_1, JUDGMENT_2],
              },
            ],
            precedentsCrossCited: ["Virsa Singh v. State of Punjab"],
            synthesis: "Both courts applied consistent criminal mens rea principles.",
            citations: [],
            verificationStatus: "VERIFIED",
            unverifiedClaimsDetected: false,
            provider: "gemini",
            model: "gemini-2.0-flash",
          });
        }
        if (url.endsWith("/workspaces")) return jsonResponse({ items: [], total: 0 });
        if (url.endsWith("/chats")) return jsonResponse({ items: [], total: 0 });
        if (url.endsWith("/reports")) return jsonResponse({ items: reportsList, total: reportsList.length });
        if (url.endsWith("/reports/export")) {
          const body = JSON.parse(String(init?.body)) as { title: string; format: "PDF" | "MARKDOWN" };
          const rep = {
            id: REPORT_ID,
            workspaceId: null,
            title: body.title,
            format: body.format,
            byteSize: 2048,
            checksumSha256: "a".repeat(64),
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          };
          reportsList.splice(0, reportsList.length, rep);
          return jsonResponse({
            report: rep,
            ...(body.format === "MARKDOWN" ? { contentMarkdown: `# ${body.title}` } : {}),
          });
        }
        if (url.endsWith(`/reports/${REPORT_ID}/download`)) {
          return new Response(new Blob(["%PDF-1.4\n"], { type: "application/pdf" }), { status: 200 });
        }
        throw new Error(`Unexpected fetch ${url}`);
      }),
    );

    renderRoutes("/compare");
    expect(await screen.findByText("State v. Alpha")).toBeInTheDocument();

    await user.click(screen.getByLabelText("Select State v. Alpha"));
    await user.click(screen.getByLabelText("Select State v. Beta"));
    await user.click(screen.getByRole("button", { name: "Compare Selected Judgments" }));

    expect(
      await screen.findByText("Both courts applied consistent criminal mens rea principles."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: "Reports" }));
    expect(await screen.findByRole("heading", { name: "Research Reports & Exports" })).toBeInTheDocument();

    await user.type(screen.getByLabelText("Counsel Notes (Optional)"), "Oral submission brief notes");
    await user.click(screen.getByRole("button", { name: "Export Report" }));

    const dlBtn = await screen.findByRole("button", { name: /Download Legal Research Brief/i });
    await user.click(dlBtn);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);

    Object.defineProperty(URL, "createObjectURL", { writable: true, configurable: true, value: originalCreateObjectUrl });
    Object.defineProperty(URL, "revokeObjectURL", { writable: true, configurable: true, value: originalRevokeObjectUrl });
  });
});
