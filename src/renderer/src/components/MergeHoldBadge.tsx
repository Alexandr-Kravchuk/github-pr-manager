import { firstBlocker, mergeHoldLabel, mergeHoldSummary } from "../../../shared/pr-dependency";
import type { PullRequest } from "../../../shared/types";
import { cn } from "../format";
import { BlockerLink } from "./BlockerLink";

/**
 * A PR whose own description says not to merge it yet ("Do not merge before the
 * release is out"). Without it a red check that only guards that hold reads as
 * one more CI failure to fix. The card says what it needs in a few words
 * (`mergeHoldSummary`; the whole condition is on hover) and, never cut off
 * with them, links every PR the sentence names; the tile and the Cozy cell are
 * one link to the first of those still open. `variant`: as in `WaitsForBadge`.
 */
export function MergeHoldBadge({ pr, variant, className }: { pr: PullRequest; variant: "pill" | "glyph" | "cell"; className?: string }) {
  if (pr.mergeHold == null) return null;
  const label = mergeHoldLabel(pr.mergeHold);
  const refs = pr.mergeHoldPrs ?? [];
  const title = `Its description says: ${label}. It stays on hold until the description no longer says so.`;
  const color = "text-amber-700 dark:text-amber-300";
  if (variant === "pill") {
    return (
      <span className={cn("inline-flex min-w-0 max-w-[min(100%,24rem)] items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-xs font-medium", color, className)}>
        <span aria-hidden>⛔</span>
        <span className="truncate" title={title}>
          {mergeHoldSummary(pr)}
        </span>
        {refs.map((ref) => (
          <BlockerLink key={ref.url} pr={pr} blocker={ref} why={label} className="border-l border-amber-500/40 pl-1.5 underline decoration-dotted underline-offset-2" />
        ))}
      </span>
    );
  }
  const text = variant === "cell" ? "⛔ Hold" : "⛔";
  const first = firstBlocker(refs, pr.blockerPrs);
  return first ? (
    <BlockerLink pr={pr} blocker={first} why={label} className={cn(color, className)}>
      {text}
    </BlockerLink>
  ) : (
    <span title={title} className={cn("shrink-0", color, className)}>
      {text}
    </span>
  );
}
