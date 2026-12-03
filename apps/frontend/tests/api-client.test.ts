import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  apiClient,
  clearAccessToken,
  getAccessToken,
  refreshSessionToken,
  setAccessToken,
} from "@/lib/api-client";

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getHeader(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

describe("apiClient", () => {
  beforeEach(() => {
    clearAccessToken();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("attaches in-memory Bearer token without persisting tokens to web storage", async () => {
    setAccessToken("memory-jwt-1");

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(getHeader(init, "Authorization")).toBe("Bearer memory-jwt-1");
      return jsonResponse({ status: "ok" }, 200);
    });
    vi.stubGlobal("fetch", fetchMock);

    const data = await apiClient.get<{ status: string }>("/health");
    expect(data).toEqual({ status: "ok" });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    await apiClient.post("/auth/logout");
    expect(fetchMock.mock.calls[1]?.[1]?.credentials).toBe("include");
  });

  it("deduplicates concurrent 401 responses into a single /auth/refresh request", async () => {
    setAccessToken("expired-jwt");
    let refreshCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);

      if (url.endsWith("/auth/refresh")) {
        refreshCalls += 1;
        expect(init?.method).toBe("POST");
        expect(init?.credentials).toBe("include");
        await Promise.resolve();
        return jsonResponse({ accessToken: "fresh-jwt" }, 200);
      }

      const authHeader = getHeader(init, "Authorization");
      if (authHeader === "Bearer expired-jwt") {
        return jsonResponse(
          { error: { code: "TOKEN_EXPIRED", message: "Access token expired", requestId: "r-1" } },
          401,
        );
      }

      if (authHeader === "Bearer fresh-jwt") {
        return jsonResponse({ item: url }, 200);
      }

      return jsonResponse(
        { error: { code: "UNAUTHORIZED", message: "Unexpected auth header" } },
        401,
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const results = await Promise.all([
      apiClient.get<{ item: string }>("/judgments/1"),
      apiClient.get<{ item: string }>("/judgments/2"),
      apiClient.get<{ item: string }>("/judgments/3"),
    ]);

    expect(refreshCalls).toBe(1);
    expect(results).toHaveLength(3);
    expect(getAccessToken()).toBe("fresh-jwt");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("clears in-memory token and avoids infinite loops when /auth/refresh fails with 401", async () => {
    setAccessToken("stale-jwt");
    let refreshCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) {
        refreshCalls += 1;
        return jsonResponse(
          {
            error: {
              code: "REFRESH_REVOKED",
              message: "Refresh session revoked",
              requestId: "req-revoked",
            },
          },
          401,
        );
      }

      return jsonResponse(
        { error: { code: "UNAUTHORIZED", message: "Expired access token" } },
        401,
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiClient.get("/workspaces")).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      code: "REFRESH_REVOKED",
      requestId: "req-revoked",
    });

    expect(refreshCalls).toBe(1);
    expect(getAccessToken()).toBeNull();

    // Auth endpoints must never trigger refresh interception on 401.
    await expect(
      apiClient.post("/auth/login", { email: "user@example.com", password: "wrong-password" }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(refreshCalls).toBe(1);
  });

  it("parses structured backend error envelopes into ApiError", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid request payload",
            requestId: "req-val-42",
            details: { field: "title" },
          },
        },
        400,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiClient.post("/workspaces", { title: "" })).rejects.toMatchObject({
      name: "ApiError",
      status: 400,
      code: "VALIDATION_ERROR",
      message: "Invalid request payload",
      requestId: "req-val-42",
      details: { field: "title" },
    });
  });

  it("shares single-flight refreshPromise across direct refreshSessionToken calls and 401 retries", async () => {
    setAccessToken("expired-jwt");
    let refreshCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) {
        refreshCalls += 1;
        await Promise.resolve();
        return jsonResponse({ accessToken: "shared-fresh-jwt" }, 200);
      }

      if (getHeader(init, "Authorization") === "Bearer expired-jwt") {
        return jsonResponse(
          { error: { code: "TOKEN_EXPIRED", message: "Expired" } },
          401,
        );
      }

      return jsonResponse({ ok: true }, 200);
    });
    vi.stubGlobal("fetch", fetchMock);

    const [t1, t2, res] = await Promise.all([
      refreshSessionToken(),
      refreshSessionToken(),
      apiClient.get<{ ok: boolean }>("/auth/me"),
    ]);

    expect(refreshCalls).toBe(1);
    expect(t1).toBe("shared-fresh-jwt");
    expect(t2).toBe("shared-fresh-jwt");
    expect(res).toEqual({ ok: true });
    expect(getAccessToken()).toBe("shared-fresh-jwt");
  });
});
