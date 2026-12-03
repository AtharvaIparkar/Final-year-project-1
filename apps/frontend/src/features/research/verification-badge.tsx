import { CheckCircle2, AlertTriangle, HelpCircle } from "lucide-react";
import { cn } from "@/lib/cn";
import type { VerificationStatus } from "@/features/research/research.schemas";

const STATUS_STYLE: Record<VerificationStatus, { label: string; classes: string }> = {
  VERIFIED: {
    label: "Citations Verified",
    classes: "border-emerald-200 bg-emerald-50 text-emerald-700",
  },
  PARTIAL: {
    label: "Partially Verified",
    classes: "border-amber-200 bg-amber-50 text-amber-800",
  },
  UNVERIFIED: {
    label: "Unverified Citations",
    classes: "border-red-200 bg-red-50 text-destructive",
  },
  NO_CITATIONS: {
    label: "No Citations",
    classes: "border-border bg-surface text-ink-secondary",
  },
};

export function VerificationStatusBadge({
  status,
  className,
}: {
  status: VerificationStatus;
  className?: string;
}) {
  const cfg = STATUS_STYLE[status];
  const Icon =
    status === "VERIFIED"
      ? CheckCircle2
      : status === "NO_CITATIONS"
        ? HelpCircle
        : AlertTriangle;

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 text-xs font-medium",
        cfg.classes,
        className,
      )}
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      <span>{cfg.label}</span>
    </span>
  );
}
