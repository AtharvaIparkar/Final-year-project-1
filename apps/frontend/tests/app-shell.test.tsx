import "@testing-library/jest-dom/vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountView } from "@/app/router";
import { AppShell } from "@/components/layout/app-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AuthProvider } from "@/features/auth/auth-context";
import { WorkspaceHomePage } from "@/features/workspace/workspace-home-page";
import { clearAccessToken } from "@/lib/api-client";
import { createAppQueryClient } from "@/lib/query-client";

const MOCK_USER = {
  id: "u-shell-1",
  email: "counsel@example.com",
  fullName: "Justice Rao",
  role: "USER" as const,
  isActive: true,
  createdAt: "2026-11-29T00:00:00.000Z",
};

function stubAuthenticatedFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) {
        return new Response(JSON.stringify({ accessToken: "shell-jwt" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/auth/me")) {
        return new Response(JSON.stringify({ user: MOCK_USER }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ loggedOut: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
}

afterEach(() => {
  cleanup();
  clearAccessToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderApp(initialPath = "/") {
  stubAuthenticatedFetch();
  const testQueryClient = createAppQueryClient();

  return render(
    <QueryClientProvider client={testQueryClient}>
      <AuthProvider>
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route path="/" element={<AppShell />}>
              <Route index element={<WorkspaceHomePage />} />
              <Route path="account" element={<AccountView />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe("AppShell & UI primitives", () => {
  it("renders accessible workspace landmarks, user identity, and sign out control", async () => {
    renderApp("/");

    expect(await screen.findByRole("heading", { name: "Research Workspace" })).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Primary sidebar" })).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Workspace navigation" });
    expect(within(nav).getByRole("link", { name: "Workspace" })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: "Judgments" })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: "Workspaces" })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: "Research" })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: "Account" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
    expect(screen.getByRole("banner")).toBeInTheDocument();
    expect(screen.getByRole("main")).toBeInTheDocument();
  });

  it("toggles mobile drawer state accessibly and closes on Escape", async () => {
    const user = userEvent.setup();
    renderApp("/");

    const openButton = await screen.findByRole("button", { name: "Open navigation menu" });
    expect(openButton).toHaveAttribute("aria-expanded", "false");
    expect(openButton).toHaveAttribute("aria-controls", "workspace-sidebar");

    await user.click(openButton);
    expect(openButton).toHaveAttribute("aria-expanded", "true");

    await user.keyboard("{Escape}");
    expect(openButton).toHaveAttribute("aria-expanded", "false");
  });

  it("navigates cleanly between Workspace and Account views", async () => {
    const user = userEvent.setup();
    renderApp("/");

    await user.click(await screen.findByRole("link", { name: "Account" }));
    expect(screen.getByRole("heading", { name: "Account & Session" })).toBeInTheDocument();
  });

  it("renders shared form primitives with accessible label association", () => {
    render(
      <div>
        <Label htmlFor="citation-input">Citation Reference</Label>
        <Input id="citation-input" placeholder="AIR 1973 SC 1461" />
        <Button variant="outline">Inspect</Button>
      </div>,
    );

    expect(screen.getByLabelText("Citation Reference")).toHaveAttribute(
      "placeholder",
      "AIR 1973 SC 1461",
    );
    expect(screen.getByRole("button", { name: "Inspect" })).toHaveAttribute("type", "button");
  });
});
