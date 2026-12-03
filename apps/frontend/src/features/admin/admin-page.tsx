import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AdminAuditHealthPanel } from "@/features/admin/admin-audit-health-panel";
import { AdminJobsPanel } from "@/features/admin/admin-jobs-panel";
import { AdminUsersPanel } from "@/features/admin/admin-users-panel";
import { useAuth } from "@/features/auth/auth-context";

export function AdminPage() {
  const { user } = useAuth();
  const [tab, setTab] = useState<"users" | "jobs" | "system">("users");

  return (
    <section aria-labelledby="admin-heading" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 id="admin-heading" className="flex items-center gap-2 text-xl font-semibold tracking-tight text-ink">
            <ShieldCheck className="h-5 w-5 text-accent" aria-hidden="true" />
            <span>Administration Access</span>
          </h1>
          <p className="text-sm text-ink-secondary">
            Admin Console · Role Verified ({user?.role}) · User, queue, audit, and provider controls.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant={tab === "users" ? "default" : "outline"}
            onClick={() => setTab("users")}
          >
            Users
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tab === "jobs" ? "default" : "outline"}
            onClick={() => setTab("jobs")}
          >
            Ingestion Jobs
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tab === "system" ? "default" : "outline"}
            onClick={() => setTab("system")}
          >
            Audit &amp; Health
          </Button>
        </div>
      </div>

      {tab === "users" ? <AdminUsersPanel currentUserId={user?.id ?? ""} /> : null}
      {tab === "jobs" ? <AdminJobsPanel /> : null}
      {tab === "system" ? <AdminAuditHealthPanel /> : null}
    </section>
  );
}
