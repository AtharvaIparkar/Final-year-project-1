import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { clearAccessToken } from "@/lib/api-client";
import { queryClient } from "@/lib/query-client";
import { authApi } from "@/features/auth/auth.api";
import type {
  LoginFormValues,
  RegisterFormValues,
  UserDto,
} from "@/features/auth/auth.schemas";

export interface AuthContextValue {
  user: UserDto | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  login: (input: LoginFormValues) => Promise<UserDto>;
  register: (input: RegisterFormValues) => Promise<UserDto>;
  logout: () => Promise<void>;
  revokeAllSessions: () => Promise<number>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export interface AuthProviderProps {
  children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [user, setUser] = useState<UserDto | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const sessionEpochRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const epochAtStart = sessionEpochRef.current;

    void authApi.bootstrapSession().then((restoredUser) => {
      if (cancelled || sessionEpochRef.current !== epochAtStart) {
        return;
      }
      setUser(restoredUser);
      setIsLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async (input: LoginFormValues): Promise<UserDto> => {
    const authenticatedUser = await authApi.login(input);
    sessionEpochRef.current += 1;
    queryClient.clear();
    setUser(authenticatedUser);
    setIsLoading(false);
    return authenticatedUser;
  }, []);

  const register = useCallback(async (input: RegisterFormValues): Promise<UserDto> => {
    const registeredUser = await authApi.register(input);
    sessionEpochRef.current += 1;
    queryClient.clear();
    setUser(registeredUser);
    setIsLoading(false);
    return registeredUser;
  }, []);

  const logout = useCallback(async (): Promise<void> => {
    sessionEpochRef.current += 1;
    try {
      await authApi.logout();
    } finally {
      clearAccessToken();
      queryClient.clear();
      setUser(null);
      setIsLoading(false);
    }
  }, []);

  const revokeAllSessions = useCallback(async (): Promise<number> => {
    sessionEpochRef.current += 1;
    const revokedCount = await authApi.revokeAllSessions();
    clearAccessToken();
    queryClient.clear();
    setUser(null);
    setIsLoading(false);
    return revokedCount;
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isLoading,
      isAuthenticated: user !== null,
      login,
      register,
      logout,
      revokeAllSessions,
    }),
    [user, isLoading, login, register, logout, revokeAllSessions],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return ctx;
}
