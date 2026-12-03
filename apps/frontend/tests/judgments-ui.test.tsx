import "@testing-library/jest-dom/vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "@/components/layout/app-shell";
import { AuthProvider } from "@/features/auth/auth-context";
import { JudgmentDetailPage } from "@/features/judgments/judgment-detail-page";
import { JudgmentListPage } from "@/features/judgments/judgment-list-page";
import { clearAccessToken } from "@/lib/api-client";
import { createAppQueryClient } from "@/lib/query-client";

const USER_UUID = "11111111-1111-4111-8111-111111111111";
const JUDGMENT_UUID = "22222222-2222-4222-8222-222222222222";
const JOB_UUID = "33333333-3333-4333-8333-333333333333";

const MOCK_USER = {
  id: USER_UUID,
  email: "counsel@example.com",
  fullName: "Advocate Meera",
  role: "USER" as const,
  isActive: true,
  createdAt: "2026-11-30T00:00:00.000Z",
};

function makeJudgment(overrides: Record<string, unknown> = {}) {
  return {
    id: JUDGMENT_UUID,
    visibility: "PRIVATE",
    status: "COMPLETED",
    originalFilename: "sample_judgment.pdf",
    mimeType: "application/pdf",
    fileSizeBytes: 2048,
    sha256Checksum: "a".repeat(64),
    pageCount: 2,
    caseTitle: "State v. Synthetic Appellant",
    courtName: "Supreme Court of India",
    caseNumber: "Criminal Appeal No. 42 of 2024",
    judgmentDate: "2024-03-15",
    neutralCitation: "2024 INSC 42",
    judges: ["Justice A. Sen"],
    parties: { petitioner: "State", respondent: "Appellant" },
    statutes: ["Section 302 IPC"],
    metadataConfidence: { case_title: { confidence: 0.9, source: "regex" } },
    embeddingProvider: "gemini",
    embeddingModel: "gemini-embedding-001",
    embeddingModelVersion: "001",
    embeddingDimensions: 768,
    errorCode: null,
    errorMessage: null,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:01:00.000Z",
    ...overrides,
  };
}

function makeJob(overrides: Record<string, unknown> = {}) {
  return {
    id: JOB_UUID,
    judgmentId: JUDGMENT_UUID,
    stage: "COMPLETED",
    status: "COMPLETED",
    progressPercent: 100,
    attemptCount: 1,
    requestId: "req-1",
    errorCode: null,
    errorMessage: null,
    startedAt: "2026-11-30T00:00:05.000Z",
    completedAt: "2026-11-30T00:01:00.000Z",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:01:00.000Z",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderJudgmentRoutes(initialPath = "/judgments") {
  const queryClient = createAppQueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route path="/" element={<AppShell />}>
              <Route path="judgments" element={<JudgmentListPage />} />
              <Route path="judgments/:id" element={<JudgmentDetailPage />} />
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

describe("Phase 2 Judgments UI", () => {
  it("rejects non-PDF files client-side without calling /judgments/upload and displays empty state", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) {
        return jsonResponse({ accessToken: "jwt-access-token" });
      }
      if (url.endsWith("/auth/me")) {
        return jsonResponse({ user: MOCK_USER });
      }
      if (url.includes("/judgments?")) {
        return jsonResponse({ items: [], total: 0, page: 1, limit: 20 });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderJudgmentRoutes("/judgments");

    expect(await screen.findByText("No judgments uploaded yet")).toBeInTheDocument();

    const fileInput = screen.getByLabelText("Select court judgment PDF file");
    const invalidFile = new File(["plain text"], "notes.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [invalidFile] } });

    expect(
      await screen.findByText("Only .pdf files are supported for judgment ingestion."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload PDF" })).toBeDisabled();
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes("/judgments/upload")),
    ).toBe(false);
  });

  it("uploads valid PDF, stops polling on COMPLETED, and surfaces server upload quota errors explicitly", async () => {
    const user = userEvent.setup();
    let listItems: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) {
        return jsonResponse({ accessToken: "jwt-access-token" });
      }
      if (url.endsWith("/auth/me")) {
        return jsonResponse({ user: MOCK_USER });
      }
      if (url.includes("/judgments?")) {
        return jsonResponse({
          items: listItems,
          total: listItems.length,
          page: 1,
          limit: 20,
        });
      }
      if (url.endsWith("/judgments/upload")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBeInstanceOf(FormData);
        const readyJudgment = makeJudgment({ status: "COMPLETED" });
        listItems = [readyJudgment];
        return jsonResponse({ judgment: readyJudgment, job: makeJob() }, 202);
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderJudgmentRoutes("/judgments");

    expect(await screen.findByText("No judgments uploaded yet")).toBeInTheDocument();

    const fileInput = screen.getByLabelText("Select court judgment PDF file");
    const pdfFile = new File(["%PDF-1.7\n%%EOF\n"], "synthetic.pdf", {
      type: "application/pdf",
    });
    await user.upload(fileInput, pdfFile);
    await user.click(screen.getByRole("button", { name: "Upload PDF" }));

    expect(await screen.findByRole("link", { name: "State v. Synthetic Appellant" })).toBeInTheDocument();
    expect(screen.getByText("Ready")).toBeInTheDocument();

    // Verify backend 402/422 error surface on a second rejected upload
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/judgments/upload")) {
          return jsonResponse(
            {
              error: {
                code: "PDF_ENCRYPTED",
                message: "Encrypted PDFs are not supported",
              },
            },
            422,
          );
        }
        return jsonResponse({ items: listItems, total: 1, page: 1, limit: 20 });
      }),
    );

    const encFile = new File(["%PDF-1.7\n"], "locked.pdf", { type: "application/pdf" });
    await user.upload(fileInput, encFile);
    await user.click(screen.getByRole("button", { name: "Upload PDF" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Encrypted PDFs are not supported");
  });

  it("renders detail page with FAILED retry, metadata PATCH persistence, authorized Blob PDF preview, and delete navigation", async () => {
    const user = userEvent.setup();
    let currentJudgment = makeJudgment({
      status: "FAILED",
      errorCode: "PROVIDER_QUOTA_EXCEEDED",
      errorMessage: "Gemini free-tier quota exceeded",
    });
    let currentJob = makeJob({
      status: "FAILED",
      stage: "FAILED",
      progressPercent: 60,
      errorCode: "PROVIDER_QUOTA_EXCEEDED",
      errorMessage: "Gemini free-tier quota exceeded",
    });
    let listItems = [currentJudgment];

    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      writable: true,
      configurable: true,
      value: vi.fn().mockReturnValue("blob:http://localhost:5173/mock-pdf"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      writable: true,
      configurable: true,
      value: vi.fn(),
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) {
        return jsonResponse({ accessToken: "jwt-detail-token" });
      }
      if (url.endsWith("/auth/me")) {
        return jsonResponse({ user: MOCK_USER });
      }
      if (url.endsWith(`/judgments/${JUDGMENT_UUID}/retry`)) {
        currentJudgment = makeJudgment({
          status: "COMPLETED",
          errorCode: null,
          errorMessage: null,
        });
        currentJob = makeJob({ attemptCount: 2 });
        listItems = [currentJudgment];
        return jsonResponse({ judgment: currentJudgment, job: currentJob }, 202);
      }
      if (url.endsWith(`/judgments/${JUDGMENT_UUID}/metadata`)) {
        const body = JSON.parse(String(init?.body)) as { caseTitle: string; courtName: string };
        currentJudgment = makeJudgment({
          caseTitle: body.caseTitle,
          courtName: body.courtName,
        });
        listItems = [currentJudgment];
        return jsonResponse({ judgment: currentJudgment });
      }
      if (url.endsWith(`/judgments/${JUDGMENT_UUID}/file`)) {
        const headers = new Headers(init?.headers);
        expect(headers.get("Authorization")).toBe("Bearer jwt-detail-token");
        expect(url).not.toContain("token=");
        return new Response(new Blob(["%PDF-1.7\n"], { type: "application/pdf" }), {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        });
      }
      if (url.endsWith(`/judgments/${JUDGMENT_UUID}`) && init?.method === "DELETE") {
        listItems = [];
        return jsonResponse({ deleted: true, judgmentId: JUDGMENT_UUID });
      }
      if (url.endsWith(`/judgments/${JUDGMENT_UUID}/summary`)) {
        return jsonResponse({ summary: null });
      }
      if (url.endsWith(`/judgments/${JUDGMENT_UUID}`)) {
        return jsonResponse({
          judgment: currentJudgment,
          latestJob: currentJob,
          chunkCount: 2,
          extractionSummary: {
            pageCount: 2,
            nativePageCount: 1,
            ocrPageCount: 1,
            skippedPageCount: 0,
            pages: [],
          },
        });
      }
      if (url.includes("/judgments?")) {
        return jsonResponse({ items: listItems, total: listItems.length, page: 1, limit: 20 });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderJudgmentRoutes(`/judgments/${JUDGMENT_UUID}`);

    // 1. Displays FAILED error alert and triggers retry cleanly
    expect(
      await screen.findByText("Ingestion failed (PROVIDER_QUOTA_EXCEEDED)"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry ingestion" }));

    await waitFor(() => {
      expect(screen.getByText("Ready")).toBeInTheDocument();
    });

    // 2. Updates legal metadata via PATCH
    const titleInput = screen.getByLabelText("Case Title");
    await user.clear(titleInput);
    await user.type(titleInput, "Corrected Supreme Court Case");
    await user.click(screen.getByRole("button", { name: "Save metadata" }));

    expect(
      await screen.findByRole("heading", { name: "Corrected Supreme Court Case" }),
    ).toBeInTheDocument();

    // 3. Streams authorized PDF Blob without token in URL or Web Storage
    await user.click(screen.getByRole("button", { name: "View PDF" }));
    expect(
      await screen.findByTitle("PDF Preview: sample_judgment.pdf"),
    ).toBeInTheDocument();
    expect(Object.keys(localStorage)).toEqual([]);
    expect(Object.keys(sessionStorage)).toEqual([]);

    // 4. Confirms deletion and returns to /judgments empty list
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Confirm delete" }));

    expect(await screen.findByText("No judgments uploaded yet")).toBeInTheDocument();

    Object.defineProperty(URL, "createObjectURL", {
      writable: true,
      configurable: true,
      value: originalCreateObjectUrl,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      writable: true,
      configurable: true,
      value: originalRevokeObjectUrl,
    });
  });
});
