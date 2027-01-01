import { Fragment } from "react";
import type { PullRequest } from "../../../shared/types";
import { cn } from "../format";
import { BlockerLink } from "./BlockerLink";

/**
 * A PR its description says to merge after another one ("Merge after #4620")
 * while that one is still open: GitHub calls it CLEAN, so this is the only
 * place the card says why it is not "Ready to merge". Each PR it waits for is
 * a link with its preview (`BlockerLink`). `variant`: the card's pill, the
 * tile's glyph, the Cozy cell.
 */
export function WaitsForBadge({ pr, variant, className }: { pr: PullRequest; variant: "pill" | "glyph" | "cell"; className?: string }) {
  const refs = pr.waitsForPrs ?? [];
  if (refs.length === 0) return null;
  const color = "text-amber-700 dark:text-amber-300";
  if (variant === "glyph") {
    return (
      <BlockerLink pr={pr} blocker={refs[0]} className={cn(color, className)}>
        ⏸
      </BlockerLink>
    );
  }
  return (
    <span
      className={cn(
        "shrink-0",
        color,
        variant === "pill" && "inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-xs font-medium",
        className,
      )}
    >
      {variant === "pill" ? "⏸ Waits for" : "⏸ "}
      {refs.map((ref, i) => (
        <Fragment key={ref.url}>
          {i > 0 && ", "}
          <BlockerLink pr={pr} blocker={ref} />
        </Fragment>
      ))}
    </span>
  );
}
