import "@testing-library/jest-dom/vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "@/components/layout/app-shell";
import { AdminPage } from "@/features/admin/admin-page";
import { AuthProvider } from "@/features/auth/auth-context";
import { RoleGuard } from "@/features/auth/protected-route";
import { WorkspaceHomePage } from "@/features/workspace/workspace-home-page";
import { clearAccessToken } from "@/lib/api-client";
import { createAppQueryClient } from "@/lib/query-client";

const ADMIN_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const JOB_ID = "33333333-3333-4333-8333-333333333333";
const JUDGMENT_ID = "44444444-4444-4444-8444-444444444444";
const AUDIT_ID = "55555555-5555-4555-8555-555555555555";

const ADMIN_USER = {
  id: ADMIN_ID,
  email: "admin@example.com",
  fullName: "Platform Administrator",
  role: "ADMIN" as const,
  isActive: true,
  createdAt: "2026-12-01T00:00:00.000Z",
};

const REGULAR_USER = {
  id: USER_ID,
  email: "counsel@example.com",
  fullName: "Counsel User",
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
              <Route index element={<WorkspaceHomePage />} />
              <Route
                path="admin"
                element={
                  <RoleGuard allowedRoles={["ADMIN"]}>
                    <AdminPage />
                  </RoleGuard>
                }
              />
            </Route>
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe("Phase 5 Admin Console & Conditional RBAC UI", () => {
  afterEach(() => {
    cleanup();
    clearAccessToken();
    vi.unstubAllGlobals();
  });

  it("hides Admin nav link for standard USER and shows 403 UI on /admin", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) return jsonResponse({ accessToken: "u-jwt" });
        if (url.endsWith("/auth/me")) return jsonResponse({ user: REGULAR_USER });
        return jsonResponse({}, 404);
      }),
    );

    renderRoutes("/admin");
    expect(await screen.findByText("Access Restricted (403)")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Admin" })).not.toBeInTheDocument();
  });

  it("renders Admin sidebar link, manages users, retries failed jobs, and shows audit & provider health", async () => {
    const user = userEvent.setup();
    let targetActive = true;
    let jobStatus: "FAILED" | "QUEUED" = "FAILED";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) return jsonResponse({ accessToken: "a-jwt" });
        if (url.endsWith("/auth/me")) return jsonResponse({ user: ADMIN_USER });
        if (url.includes("/admin/users?")) {
          return jsonResponse({
            items: [
              { ...ADMIN_USER, judgmentCount: 0, workspaceCount: 0, updatedAt: ADMIN_USER.createdAt },
              {
                ...REGULAR_USER,
                isActive: targetActive,
                judgmentCount: 2,
                workspaceCount: 1,
                updatedAt: REGULAR_USER.createdAt,
              },
            ],
            total: 2,
            page: 1,
            limit: 50,
          });
        }
        if (url.endsWith(`/admin/users/${USER_ID}`) && init?.method === "PATCH") {
          targetActive = false;
          return jsonResponse({
            user: { ...REGULAR_USER, isActive: false, updatedAt: "2026-12-01T00:00:00.000Z" },
          });
        }
        if (url.includes("/admin/jobs?")) {
          return jsonResponse({
            items: [
              {
                id: JOB_ID,
                judgmentId: JUDGMENT_ID,
                userId: USER_ID,
                userEmail: REGULAR_USER.email,
                judgmentTitle: "Failed Synthetic Judgment",
                judgmentStatus: jobStatus,
                stage: jobStatus,
                status: jobStatus,
                progressPercent: jobStatus === "FAILED" ? 60 : 0,
                attemptCount: jobStatus === "FAILED" ? 1 : 2,
                errorCode: jobStatus === "FAILED" ? "PROVIDER_UNAVAILABLE" : null,
                errorMessage: jobStatus === "FAILED" ? "Transient upstream timeout" : null,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            ],
            total: 1,
            page: 1,
            limit: 50,
          });
        }
        if (url.endsWith(`/admin/jobs/${JOB_ID}/retry`) && init?.method === "POST") {
          jobStatus = "QUEUED";
          return jsonResponse({
            job: {
              id: JOB_ID,
              judgmentId: JUDGMENT_ID,
              status: "QUEUED",
              stage: "QUEUED",
              attemptCount: 2,
            },
          }, 202);
        }
        if (url.endsWith("/admin/providers/health")) {
          return jsonResponse({
            status: "healthy",
            checkedAt: "2026-12-01T00:00:00.000Z",
            services: {
              postgres: "ok",
              redis: "ok",
              storage: "ok",
              aiService: "ok",
            },
            embeddingConfig: {
              provider: "gemini",
              modelName: "gemini-embedding-001",
              modelVersion: "001",
              dimensions: 768,
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
            aiServiceDetails: { allowPaidFallback: false },
          });
        }
        if (url.includes("/admin/audit-logs?")) {
          return jsonResponse({
            items: [
              {
                id: AUDIT_ID,
                actorUserId: ADMIN_ID,
                actorEmail: ADMIN_USER.email,
                actorRole: "ADMIN",
                action: "ADMIN_JOB_RETRIED",
                resourceType: "ingestion_job",
                resourceId: JOB_ID,
                ipAddress: "127.0.0.1",
                requestId: "req-1",
                createdAt: "2026-12-01T00:00:00.000Z",
              },
            ],
            total: 1,
            page: 1,
            limit: 30,
          });
        }
        throw new Error(`Unexpected fetch ${url}`);
      }),
    );

    renderRoutes("/admin");
    expect(await screen.findByRole("link", { name: "Admin" })).toBeInTheDocument();
    expect(await screen.findByText(/Counsel User/)).toBeInTheDocument();

    // Disable target user cleanly
    await user.click(screen.getAllByRole("button", { name: "Disable" })[1]!);
    expect(await screen.findByText(/Status: Disabled/)).toBeInTheDocument();

    // Retry failed job cleanly
    await user.click(screen.getByRole("button", { name: "Ingestion Jobs" }));
    expect(await screen.findByText(/Failed Synthetic Judgment/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry Job" }));
    expect(await screen.findByText(/Attempt #2/)).toBeInTheDocument();

    // Inspect Audit & Provider Health tab
    await user.click(screen.getByRole("button", { name: "Audit & Health" }));
    expect(await screen.findByText("ADMIN_JOB_RETRIED")).toBeInTheDocument();
    expect(screen.getByText(/gemini-embedding-001/)).toBeInTheDocument();
  });
});
