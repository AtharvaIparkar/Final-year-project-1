import { createBrowserRouter, Navigate, type RouteObject } from "react-router-dom";
import { AppShell } from "@/components/layout/app-shell";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { useAuth } from "@/features/auth/auth-context";
import { LoginPage } from "@/features/auth/login-page";
import { GuestRoute, ProtectedRoute, RoleGuard } from "@/features/auth/protected-route";
import { RegisterPage } from "@/features/auth/register-page";
import { AdminPage } from "@/features/admin/admin-page";
import { ComparePage } from "@/features/analysis/compare-page";
import { JudgmentDetailPage } from "@/features/judgments/judgment-detail-page";
import { JudgmentListPage } from "@/features/judgments/judgment-list-page";
import { ReportsPage } from "@/features/reports/reports-page";
import { ResearchPage } from "@/features/research/research-page";
import { WorkspaceHomePage } from "@/features/workspace/workspace-home-page";
import { WorkspacesPage } from "@/features/workspaces/workspaces-page";

export function AccountView() {
  const { user } = useAuth();

  return (
    <section aria-labelledby="account-heading" className="space-y-6">
      <div className="space-y-1">
        <h1 id="account-heading" className="text-xl font-semibold tracking-tight text-ink">
          Account &amp; Session
        </h1>
        <p className="text-sm text-ink-secondary">
          Account identity and active session security policy.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Profile Summary</CardTitle>
          <CardDescription>
            Access tokens stay in memory only while refresh rotation uses httpOnly cookies.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-1.5 text-sm text-ink-secondary">
          {user ? (
            <>
              <p>
                <span className="font-medium text-ink">Name:</span> {user.fullName}
              </p>
              <p>
                <span className="font-medium text-ink">Email:</span> {user.email}
              </p>
              <p>
                <span className="font-medium text-ink">Role:</span> {user.role}
              </p>
            </>
          ) : null}
        </CardContent>
      </Card>
    </section>
  );
}

export function AdminStatusView() {
  return <AdminPage />;
}

export const appRoutes: RouteObject[] = [
  {
    element: <GuestRoute />,
    children: [
      {
        path: "/login",
        element: <LoginPage />,
      },
      {
        path: "/register",
        element: <RegisterPage />,
      },
    ],
  },
  {
    path: "/",
    element: <ProtectedRoute />,
    children: [
      {
        element: <AppShell />,
        children: [
          {
            index: true,
            element: <WorkspaceHomePage />,
          },
          {
            path: "judgments",
            element: <JudgmentListPage />,
          },
          {
            path: "judgments/:id",
            element: <JudgmentDetailPage />,
          },
          {
            path: "workspaces",
            element: <WorkspacesPage />,
          },
          {
            path: "research",
            element: <ResearchPage />,
          },
          {
            path: "compare",
            element: <ComparePage />,
          },
          {
            path: "reports",
            element: <ReportsPage />,
          },
          {
            path: "account",
            element: <AccountView />,
          },
          {
            path: "admin",
            element: (
              <RoleGuard allowedRoles={["ADMIN"]}>
                <AdminPage />
              </RoleGuard>
            ),
          },
        ],
      },
    ],
  },
  {
    path: "*",
    element: <Navigate to="/" replace />,
  },
];

export const router = createBrowserRouter(appRoutes);
