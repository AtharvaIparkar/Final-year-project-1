import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Navigate, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountView, AdminStatusView } from "@/app/router";
import { AppShell } from "@/components/layout/app-shell";
import { AuthProvider } from "@/features/auth/auth-context";
import type { UserDto } from "@/features/auth/auth.schemas";
import { LoginPage } from "@/features/auth/login-page";
import { GuestRoute, ProtectedRoute, RoleGuard } from "@/features/auth/protected-route";
import { RegisterPage } from "@/features/auth/register-page";
import { WorkspaceHomePage } from "@/features/workspace/workspace-home-page";
import { clearAccessToken, getAccessToken } from "@/lib/api-client";
import { createAppQueryClient } from "@/lib/query-client";

const USER_FIXTURE = {
  id: "u-auth-1",
  email: "advocate@example.com",
  fullName: "Advocate Kavya",
  role: "USER" as const,
  isActive: true,
  createdAt: "2026-11-29T00:00:00.000Z",
};

const ADMIN_FIXTURE = {
  ...USER_FIXTURE,
  id: "u-admin-1",
  email: "admin@example.com",
  fullName: "Chief Registrar",
  role: "ADMIN" as const,
};

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderWithAuthRoutes(initialPath = "/", useStrictMode = false) {
  const testQueryClient = createAppQueryClient();
  const tree = (
    <QueryClientProvider client={testQueryClient}>
      <AuthProvider>
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route element={<GuestRoute />}>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/register" element={<RegisterPage />} />
            </Route>
            <Route path="/" element={<ProtectedRoute />}>
              <Route element={<AppShell />}>
                <Route index element={<WorkspaceHomePage />} />
                <Route path="account" element={<AccountView />} />
                <Route
                  path="admin"
                  element={
                    <RoleGuard allowedRoles={["ADMIN"]}>
                      <AdminStatusView />
                    </RoleGuard>
                  }
                />
              </Route>
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>
  );

  return render(useStrictMode ? <StrictMode>{tree}</StrictMode> : tree);
}

afterEach(() => {
  cleanup();
  clearAccessToken();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Frontend Auth Screens, Guards & Session Lifecycle", () => {
  it("redirects unauthenticated users from protected workspace to /login", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error: { code: "INVALID_REFRESH_TOKEN", message: "No cookie" } }, 401),
      ),
    );

    renderWithAuthRoutes("/");

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(getAccessToken()).toBeNull();
  });

  it("shows client Zod validation errors on invalid login input without calling backend", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/auth/refresh")) {
        return jsonResponse({ error: { code: "INVALID_REFRESH_TOKEN", message: "No cookie" } }, 401);
      }
      return jsonResponse({}, 500);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithAuthRoutes("/login");

    await screen.findByRole("heading", { name: "Sign in" });
    await user.type(screen.getByLabelText("Email"), "not-an-email");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByText("Enter a valid email address")).toBeInTheDocument();
    expect(await screen.findByText("Password is required")).toBeInTheDocument();
    const loginCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/auth/login"));
    expect(loginCalls).toHaveLength(0);
  });

  it("displays backend 401 login error, prevents duplicate submit while pending, and succeeds on valid login", async () => {
    const user = userEvent.setup();
    const deferred: { resolve: ((res: Response) => void) | undefined } = { resolve: undefined };
    let loginCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({ error: { code: "INVALID_REFRESH_TOKEN", message: "Missing" } }, 401);
        }
        if (url.endsWith("/auth/login")) {
          loginCalls += 1;
          if (loginCalls === 1) {
            return jsonResponse(
              { error: { code: "INVALID_CREDENTIALS", message: "Invalid email or password" } },
              401,
            );
          }
          return await new Promise<Response>((resolve) => {
            deferred.resolve = resolve;
          });
        }
        return jsonResponse({}, 404);
      }),
    );

    renderWithAuthRoutes("/login");
    await screen.findByRole("heading", { name: "Sign in" });

    // Password toggle check
    const passwordInput = screen.getByLabelText("Password");
    expect(passwordInput).toHaveAttribute("type", "password");
    await user.click(screen.getByRole("button", { name: "Show password" }));
    expect(passwordInput).toHaveAttribute("type", "text");

    await user.type(screen.getByLabelText("Email"), USER_FIXTURE.email);
    await user.type(passwordInput, "WrongPass123");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByText("Invalid email or password")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();

    // Pending duplicate-submit prevention then successful transition
    await user.clear(passwordInput);
    await user.type(passwordInput, "CorrectPass!2026");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    const pendingButton = screen.getByRole("button", { name: "Signing in..." });
    expect(pendingButton).toBeDisabled();
    expect(loginCalls).toBe(2);

    deferred.resolve?.(jsonResponse({ user: USER_FIXTURE, accessToken: "mem-jwt-login" }, 200));

    expect(await screen.findByRole("heading", { name: "Research Workspace" })).toBeInTheDocument();
    expect(screen.getAllByText(USER_FIXTURE.fullName).length).toBeGreaterThanOrEqual(1);
    expect(getAccessToken()).toBe("mem-jwt-login");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("validates registration form and navigates into protected workspace on registration", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({ error: { code: "INVALID_REFRESH_TOKEN", message: "Missing" } }, 401);
        }
        if (url.endsWith("/auth/register")) {
          return jsonResponse({ user: USER_FIXTURE, accessToken: "mem-jwt-reg" }, 201);
        }
        return jsonResponse({}, 404);
      }),
    );

    renderWithAuthRoutes("/register");
    await screen.findByRole("heading", { name: "Create account" });

    await user.type(screen.getByLabelText("Full name"), "A");
    await user.type(screen.getByLabelText("Email"), "bad");
    await user.type(screen.getByLabelText("Password"), "short");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(
      await screen.findByText("Full name must be at least 2 characters"),
    ).toBeInTheDocument();
    expect(await screen.findByText("Enter a valid email address")).toBeInTheDocument();
    expect(await screen.findByText("Password must be at least 8 characters")).toBeInTheDocument();

    await user.clear(screen.getByLabelText("Full name"));
    await user.type(screen.getByLabelText("Full name"), USER_FIXTURE.fullName);
    await user.clear(screen.getByLabelText("Email"));
    await user.type(screen.getByLabelText("Email"), USER_FIXTURE.email);
    await user.clear(screen.getByLabelText("Password"));
    await user.type(screen.getByLabelText("Password"), "StrongPass!2026");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(await screen.findByRole("heading", { name: "Research Workspace" })).toBeInTheDocument();
    expect(getAccessToken()).toBe("mem-jwt-reg");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("restores session with single /auth/refresh even under React StrictMode and redirects authenticated users away from /login", async () => {
    let refreshCount = 0;
    let meCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) {
          refreshCount += 1;
          await Promise.resolve();
          return jsonResponse({ accessToken: "strict-restored-jwt" }, 200);
        }
        if (url.endsWith("/auth/me")) {
          meCount += 1;
          return jsonResponse({ user: USER_FIXTURE }, 200);
        }
        return jsonResponse({}, 404);
      }),
    );

    renderWithAuthRoutes("/login", true);

    expect(await screen.findByRole("heading", { name: "Research Workspace" })).toBeInTheDocument();
    expect(refreshCount).toBe(1);
    expect(meCount).toBe(1);
    expect(getAccessToken()).toBe("strict-restored-jwt");
  });

  it("enforces RoleGuard (USER blocked with 403 UI, ADMIN allowed) and logs out cleanly", async () => {
    const user = userEvent.setup();
    let currentUser: UserDto = USER_FIXTURE;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({ accessToken: "role-jwt" }, 200);
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({ user: currentUser }, 200);
        }
        if (url.endsWith("/auth/logout")) {
          return jsonResponse({ loggedOut: true }, 200);
        }
        return jsonResponse({}, 404);
      }),
    );

    renderWithAuthRoutes("/admin");
    expect(await screen.findByText("Access Restricted (403)")).toBeInTheDocument();

    // Sign out redirects to /login and clears access token
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    await waitFor(() => expect(getAccessToken()).toBeNull());

    // ADMIN role permitted on /admin
    cleanup();
    currentUser = ADMIN_FIXTURE;
    renderWithAuthRoutes("/admin");
    expect(await screen.findByRole("heading", { name: "Administration Access" })).toBeInTheDocument();
  });
});
