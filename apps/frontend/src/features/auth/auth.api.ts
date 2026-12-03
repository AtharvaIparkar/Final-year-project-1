import {
  apiClient,
  clearAccessToken,
  refreshSessionToken,
  setAccessToken,
} from "@/lib/api-client";
import {
  adminCheckResponseSchema,
  authSessionResponseSchema,
  logoutResponseSchema,
  meResponseSchema,
  revokeSessionsResponseSchema,
  type LoginFormValues,
  type RegisterFormValues,
  type UserDto,
} from "@/features/auth/auth.schemas";

let bootstrapPromise: Promise<UserDto | null> | null = null;

export const authApi = {
  async register(input: RegisterFormValues): Promise<UserDto> {
    const raw = await apiClient.post<unknown>("/auth/register", {
      fullName: input.fullName,
      email: input.email,
      password: input.password,
    });
    const parsed = authSessionResponseSchema.parse(raw);
    setAccessToken(parsed.accessToken);
    return parsed.user;
  },

  async login(input: LoginFormValues): Promise<UserDto> {
    const raw = await apiClient.post<unknown>("/auth/login", {
      email: input.email,
      password: input.password,
    });
    const parsed = authSessionResponseSchema.parse(raw);
    setAccessToken(parsed.accessToken);
    return parsed.user;
  },

  async refresh(): Promise<string> {
    return refreshSessionToken();
  },

  async me(): Promise<UserDto> {
    const raw = await apiClient.get<unknown>("/auth/me");
    const parsed = meResponseSchema.parse(raw);
    return parsed.user;
  },

  async logout(): Promise<void> {
    try {
      const raw = await apiClient.post<unknown>("/auth/logout");
      logoutResponseSchema.parse(raw);
    } finally {
      clearAccessToken();
    }
  },

  async revokeAllSessions(): Promise<number> {
    const raw = await apiClient.post<unknown>("/auth/revoke-sessions");
    const parsed = revokeSessionsResponseSchema.parse(raw);
    clearAccessToken();
    return parsed.revokedCount;
  },

  async checkAdmin(): Promise<{ ok: boolean; role: "USER" | "ADMIN" }> {
    const raw = await apiClient.get<unknown>("/auth/admin-check");
    return adminCheckResponseSchema.parse(raw);
  },

  // Single-flight bootstrap prevents StrictMode double-mounts from racing /auth/refresh.
  bootstrapSession(): Promise<UserDto | null> {
    if (!bootstrapPromise) {
      bootstrapPromise = (async () => {
        try {
          await refreshSessionToken();
          return await authApi.me();
        } catch {
          clearAccessToken();
          return null;
        }
      })().finally(() => {
        bootstrapPromise = null;
      });
    }
    return bootstrapPromise;
  },
};
