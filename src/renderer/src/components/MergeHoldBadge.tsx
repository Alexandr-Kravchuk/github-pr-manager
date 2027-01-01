import { mergeHoldLabel } from "../../../shared/pr-dependency";
import type { PullRequest } from "../../../shared/types";
import { cn } from "../format";

/**
 * A PR whose own description says not to merge it yet ("Do not merge before the
 * release is out"). Without it a red check that only guards that hold reads as
 * one more CI failure to fix. The card says the condition; the tile and the
 * Cozy cell only mark it, with the condition on hover. `variant`: as in
 * `WaitsForBadge`.
 */
export function MergeHoldBadge({ pr, variant, className }: { pr: PullRequest; variant: "pill" | "glyph" | "cell"; className?: string }) {
  if (pr.mergeHold == null) return null;
  const label = mergeHoldLabel(pr.mergeHold);
  return (
    <span
      title={`Its description says: ${label}. It stays on hold until the description no longer says so.`}
      className={cn(
        "text-amber-700 dark:text-amber-300",
        variant === "pill"
          ? "inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-xs font-medium"
          : "shrink-0",
        className,
      )}
    >
      <span aria-hidden>⛔</span>
      {variant === "pill" && <span className="truncate">{label}</span>}
      {variant === "cell" && " Hold"}
    </span>
  );
}
