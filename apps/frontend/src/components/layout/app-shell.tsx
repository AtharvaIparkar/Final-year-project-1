import { useCallback, useEffect, useState } from "react";
import {
  BookOpen,
  FileDown,
  FileText,
  FolderKanban,
  GitCompare,
  LogOut,
  Menu,
  Scale,
  Search,
  ShieldCheck,
  User,
  X,
} from "lucide-react";
import { NavLink, Outlet, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/features/auth/auth-context";
import { cn } from "@/lib/cn";

const NAV_ITEMS = [
  {
    to: "/",
    label: "Workspace",
    icon: BookOpen,
    end: true,
  },
  {
    to: "/judgments",
    label: "Judgments",
    icon: FileText,
    end: false,
  },
  {
    to: "/workspaces",
    label: "Workspaces",
    icon: FolderKanban,
    end: false,
  },
  {
    to: "/research",
    label: "Research",
    icon: Search,
    end: false,
  },
  {
    to: "/compare",
    label: "Compare",
    icon: GitCompare,
    end: false,
  },
  {
    to: "/reports",
    label: "Reports",
    icon: FileDown,
    end: false,
  },
  {
    to: "/account",
    label: "Account",
    icon: User,
    end: false,
  },
] as const;

export function AppShell() {
  const { user, logout } = useAuth();
  const visibleNavItems =
    user?.role === "ADMIN"
      ? [
          ...NAV_ITEMS,
          {
            to: "/admin",
            label: "Admin",
            icon: ShieldCheck,
            end: false,
          },
        ]
      : NAV_ITEMS;
  const navigate = useNavigate();
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);

  const handleCloseMobileNav = useCallback(() => {
    setIsMobileNavOpen(false);
  }, []);

  const handleToggleMobileNav = useCallback(() => {
    setIsMobileNavOpen((prev) => !prev);
  }, []);

  const handleSignOut = useCallback(async () => {
    setIsSigningOut(true);
    try {
      await logout();
      navigate("/login", { replace: true });
    } finally {
      setIsSigningOut(false);
    }
  }, [logout, navigate]);

  useEffect(() => {
    if (!isMobileNavOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsMobileNavOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isMobileNavOpen]);

  return (
    <div className="flex min-h-screen bg-canvas text-ink">
      {isMobileNavOpen ? (
        <div
          className="fixed inset-0 z-30 bg-ink/20 md:hidden"
          onClick={handleCloseMobileNav}
          aria-hidden="true"
        />
      ) : null}

      <aside
        id="workspace-sidebar"
        aria-label="Primary sidebar"
        className={cn(
          "fixed inset-y-0 left-0 z-40 flex w-60 shrink-0 flex-col border-r border-border bg-surface transition-transform duration-150 md:static md:translate-x-0",
          isMobileNavOpen ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="flex h-14 items-center justify-between border-b border-border px-4">
          <div className="flex items-center gap-2 text-sm font-semibold tracking-tight text-ink">
            <Scale className="h-4 w-4 text-accent" aria-hidden="true" />
            <span>Legal Research</span>
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="md:hidden"
            onClick={handleCloseMobileNav}
            aria-label="Close navigation menu"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>

        <nav aria-label="Workspace navigation" className="flex-1 space-y-1 p-3">
          {visibleNavItems.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              onClick={handleCloseMobileNav}
              className={({ isActive }) =>
                cn(
                  "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  isActive
                    ? "bg-canvas text-ink shadow-xs ring-1 ring-border"
                    : "text-ink-secondary hover:bg-muted hover:text-ink",
                )
              }
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>

        <div className="border-t border-border p-3">
          {user ? (
            <div className="mb-2 px-1">
              <p className="truncate text-xs font-medium text-ink">{user.fullName}</p>
              <p className="truncate text-xs text-ink-muted">{user.email}</p>
            </div>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            className="w-full justify-start"
            onClick={handleSignOut}
            disabled={isSigningOut}
          >
            <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isSigningOut ? "Signing out..." : "Sign out"}</span>
          </Button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 items-center justify-between border-b border-border bg-canvas px-4 md:px-6">
          <div className="flex items-center gap-3">
            <Button
              variant="outline"
              size="icon"
              className="md:hidden"
              onClick={handleToggleMobileNav}
              aria-expanded={isMobileNavOpen}
              aria-controls="workspace-sidebar"
              aria-label={isMobileNavOpen ? "Close navigation menu" : "Open navigation menu"}
            >
              <Menu className="h-4 w-4" aria-hidden="true" />
            </Button>
            <span className="text-sm font-medium text-ink">
              Judgment Analysis Workspace
            </span>
          </div>
        </header>

        <main id="main-content" className="flex-1 px-4 py-6 md:px-8 md:py-8">
          <div className="mx-auto w-full max-w-6xl">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
