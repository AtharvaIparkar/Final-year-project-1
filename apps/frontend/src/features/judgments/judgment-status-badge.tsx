import { cn } from "@/lib/cn";
import { isJudgmentStatusActive, type JudgmentStatus } from "@/features/judgments/judgments.schemas";

const STATUS_DISPLAY: Record<JudgmentStatus, { label: string; badgeClass: string }> = {
  UPLOADING: {
    label: "Uploading",
    badgeClass: "border-border bg-surface text-ink-secondary",
  },
  QUEUED: {
    label: "Queued",
    badgeClass: "border-border bg-surface text-ink-secondary",
  },
  PROCESSING: {
    label: "Processing",
    badgeClass: "border-blue-200 bg-blue-50 text-blue-700",
  },
  EXTRACTING: {
    label: "Extracting",
    badgeClass: "border-blue-200 bg-blue-50 text-blue-700",
  },
  OCR_PROCESSING: {
    label: "OCR",
    badgeClass: "border-amber-200 bg-amber-50 text-amber-800",
  },
  CHUNKING: {
    label: "Chunking",
    badgeClass: "border-blue-200 bg-blue-50 text-blue-700",
  },
  EMBEDDING: {
    label: "Embedding",
    badgeClass: "border-blue-200 bg-blue-50 text-blue-700",
  },
  COMPLETED: {
    label: "Ready",
    badgeClass: "border-emerald-200 bg-emerald-50 text-emerald-700",
  },
  FAILED: {
    label: "Failed",
    badgeClass: "border-red-200 bg-red-50 text-destructive",
  },
};

export interface JudgmentStatusBadgeProps {
  status: JudgmentStatus;
  className?: string;
}

export function JudgmentStatusBadge({ status, className }: JudgmentStatusBadgeProps) {
  const display = STATUS_DISPLAY[status];
  const isActive = isJudgmentStatusActive(status);

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-sm border px-2 py-0.5 text-xs font-medium",
        display.badgeClass,
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "h-1.5 w-1.5 rounded-full",
          status === "COMPLETED"
            ? "bg-emerald-600"
            : status === "FAILED"
              ? "bg-destructive"
              : isActive
                ? "bg-accent"
                : "bg-ink-muted",
        )}
      />
      <span>{display.label}</span>
    </span>
  );
}
