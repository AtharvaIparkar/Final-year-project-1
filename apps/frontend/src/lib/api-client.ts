import { z } from "zod";

const frontendEnvSchema = z.object({
  VITE_API_BASE_URL: z
    .string()
    .trim()
    .min(1)
    .default("http://localhost:4000/api/v1"),
});

const backendErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
    details: z.unknown().optional(),
  }),
});

const refreshResponseSchema = z.object({
  accessToken: z.string().min(1),
});

const AUTH_NO_REFRESH_PATHS = new Set([
  "/auth/login",
  "/auth/register",
  "/auth/refresh",
  "/auth/logout",
]);

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly requestId: string | undefined;
  public readonly details: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }
}

function resolveApiBaseUrl(): string {
  const rawUrl = import.meta.env.VITE_API_BASE_URL;
  const parsed = frontendEnvSchema.parse({
    VITE_API_BASE_URL: typeof rawUrl === "string" && rawUrl.trim() !== "" ? rawUrl : undefined,
  });
  return parsed.VITE_API_BASE_URL.replace(/\/+$/, "");
}

function normalizePath(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}

function isAuthEndpoint(path: string): boolean {
  const normalized = normalizePath(path);
  return normalized.startsWith("/auth/");
}

function isRefreshExcluded(path: string): boolean {
  const normalized = normalizePath(path);
  const pathWithoutQuery = normalized.split("?")[0] ?? normalized;
  return AUTH_NO_REFRESH_PATHS.has(pathWithoutQuery);
}

let accessToken: string | null = null;
let refreshPromise: Promise<string> | null = null;

export function getAccessToken(): string | null {
  return accessToken;
}

export function setAccessToken(token: string | null): void {
  accessToken = token;
}

export function clearAccessToken(): void {
  accessToken = null;
}

export function refreshSessionToken(): Promise<string> {
  return refreshAccessToken(resolveApiBaseUrl());
}

async function parseApiError(response: Response): Promise<ApiError> {
  try {
    const raw: unknown = await response.json();
    const parsed = backendErrorEnvelopeSchema.safeParse(raw);
    if (parsed.success) {
      return new ApiError(
        response.status,
        parsed.data.error.code,
        parsed.data.error.message,
        parsed.data.error.requestId,
        parsed.data.error.details,
      );
    }
  } catch {
    // Response body is not valid JSON; fall back to HTTP status text.
  }

  return new ApiError(
    response.status,
    `HTTP_${response.status}`,
    response.statusText || "Request failed",
  );
}

async function refreshAccessToken(baseUrl: string): Promise<string> {
  if (!refreshPromise) {
    refreshPromise = (async () => {
      const response = await fetch(`${baseUrl}/auth/refresh`, {
        method: "POST",
        credentials: "include",
        headers: {
          Accept: "application/json",
        },
      });

      if (!response.ok) {
        clearAccessToken();
        throw await parseApiError(response);
      }

      const payload: unknown = await response.json();
      const parsed = refreshResponseSchema.safeParse(payload);
      if (!parsed.success) {
        clearAccessToken();
        throw new ApiError(
          response.status,
          "INVALID_REFRESH_RESPONSE",
          "Server returned an invalid refresh token payload",
        );
      }

      setAccessToken(parsed.data.accessToken);
      return parsed.data.accessToken;
    })().finally(() => {
      refreshPromise = null;
    });
  }

  return refreshPromise;
}

export interface ApiRequestOptions extends Omit<RequestInit, "body"> {
  body?: BodyInit | Record<string, unknown> | null;
}

function serializeBody(
  body: ApiRequestOptions["body"],
  headers: Headers,
): BodyInit | null | undefined {
  if (body === undefined || body === null) {
    return body;
  }

  if (
    typeof body === "string" ||
    body instanceof FormData ||
    body instanceof URLSearchParams ||
    body instanceof Blob ||
    body instanceof ArrayBuffer
  ) {
    return body;
  }

  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return JSON.stringify(body);
}

async function executeFetchResponse(
  path: string,
  options: ApiRequestOptions,
  isRetry: boolean,
): Promise<Response> {
  const baseUrl = resolveApiBaseUrl();
  const normalizedPath = normalizePath(path);
  const { body: rawBody, headers: rawHeaders, credentials: rawCredentials, ...fetchOptions } =
    options;
  const headers = new Headers(rawHeaders);

  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }

  const token = getAccessToken();
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  const credentials: RequestCredentials =
    rawCredentials ?? (isAuthEndpoint(normalizedPath) ? "include" : "same-origin");

  const serializedBody = serializeBody(rawBody, headers);

  const response = await fetch(`${baseUrl}${normalizedPath}`, {
    ...fetchOptions,
    headers,
    credentials,
    ...(serializedBody !== undefined ? { body: serializedBody } : {}),
  });

  if (
    response.status === 401 &&
    !isRetry &&
    !isRefreshExcluded(normalizedPath)
  ) {
    const newToken = await refreshAccessToken(baseUrl);
    const retryHeaders = new Headers(options.headers);
    retryHeaders.set("Authorization", `Bearer ${newToken}`);
    return executeFetchResponse(
      normalizedPath,
      {
        ...options,
        headers: retryHeaders,
      },
      true,
    );
  }

  if (!response.ok) {
    throw await parseApiError(response);
  }

  return response;
}

async function executeRequest<T>(
  path: string,
  options: ApiRequestOptions,
  isRetry: boolean,
): Promise<T> {
  const response = await executeFetchResponse(path, options, isRetry);

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

export const apiClient = {
  request<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    return executeRequest<T>(path, options, false);
  },

  get<T>(path: string, options: Omit<ApiRequestOptions, "method" | "body"> = {}): Promise<T> {
    return executeRequest<T>(path, { ...options, method: "GET" }, false);
  },

  async getBlob(
    path: string,
    options: Omit<ApiRequestOptions, "method" | "body"> = {},
  ): Promise<Blob> {
    const response = await executeFetchResponse(
      path,
      {
        ...options,
        method: "GET",
        headers: {
          Accept: "application/pdf,application/octet-stream",
          ...options.headers,
        },
      },
      false,
    );
    return response.blob();
  },

  post<T>(
    path: string,
    body?: ApiRequestOptions["body"],
    options: Omit<ApiRequestOptions, "method" | "body"> = {},
  ): Promise<T> {
    return executeRequest<T>(
      path,
      { ...options, method: "POST", ...(body !== undefined ? { body } : {}) },
      false,
    );
  },

  patch<T>(
    path: string,
    body?: ApiRequestOptions["body"],
    options: Omit<ApiRequestOptions, "method" | "body"> = {},
  ): Promise<T> {
    return executeRequest<T>(
      path,
      { ...options, method: "PATCH", ...(body !== undefined ? { body } : {}) },
      false,
    );
  },

  delete<T>(
    path: string,
    options: Omit<ApiRequestOptions, "method" | "body"> = {},
  ): Promise<T> {
    return executeRequest<T>(path, { ...options, method: "DELETE" }, false);
  },
};
