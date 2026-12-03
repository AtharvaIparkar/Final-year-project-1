import type { ReactNode } from "react";
import { Link, Navigate, Outlet, useLocation } from "react-router-dom";
import { buttonVariants } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { useAuth } from "@/features/auth/auth-context";
import type { UserRole } from "@/features/auth/auth.schemas";

function SessionCheckingState() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex min-h-screen items-center justify-center bg-surface px-4 text-sm text-ink-secondary"
    >
      Verifying session...
    </div>
  );
}

interface GuardProps {
  children?: ReactNode;
}

export function ProtectedRoute({ children }: GuardProps) {
  const { isAuthenticated, isLoading } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return <SessionCheckingState />;
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace state={{ from: location }} />;
  }

  return <>{children ?? <Outlet />}</>;
}

interface FromLocationState {
  from?: {
    pathname?: string;
    search?: string;
    hash?: string;
  };
}

export function GuestRoute({ children }: GuardProps) {
  const { isAuthenticated, isLoading } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return <SessionCheckingState />;
  }

  if (isAuthenticated) {
    const state = location.state as FromLocationState | null;
    const target = state?.from?.pathname
      ? `${state.from.pathname}${state.from.search ?? ""}${state.from.hash ?? ""}`
      : "/";
    return <Navigate to={target} replace />;
  }

  return <>{children ?? <Outlet />}</>;
}

export interface RoleGuardProps extends GuardProps {
  allowedRoles: readonly UserRole[];
}

export function RoleGuard({ allowedRoles, children }: RoleGuardProps) {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    return <SessionCheckingState />;
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  if (!allowedRoles.includes(user.role)) {
    return (
      <Card role="alert" className="max-w-lg">
        <CardHeader>
          <CardTitle>Access Restricted (403)</CardTitle>
          <CardDescription>
            Your account role ({user.role}) does not have permission to view this section.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Link to="/" className={buttonVariants({ variant: "outline" })}>
            Return to Workspace
          </Link>
        </CardContent>
      </Card>
    );
  }

  return <>{children ?? <Outlet />}</>;
}
