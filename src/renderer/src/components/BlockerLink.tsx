import { useContext, type ReactNode } from "react";
import { blockerRefs, mergeHoldLabel, type PrRef } from "../../../shared/pr-dependency";
import { repoShortName } from "../../../shared/pr-table";
import type { PullRequest } from "../../../shared/types";
import { cn } from "../format";
import { LinkedPrMarker, type LinkedPrView } from "./LinkedPrMarker";
import { PrsByUrlContext, viewOfPr } from "./linked-pr";

/** "#4620", or "clio#2235" for another repository: the owner is in the preview's link. */
function shortRef(ref: PrRef, ownRepo: string): string {
  return ref.repo.toLowerCase() === ownRepo.toLowerCase() ? `#${ref.number}` : `${repoShortName(ref.repo)}#${ref.number}`;
}

/**
 * A PR that `pr`'s description waits for: a click opens it, a hover outlines
 * its card or previews it, as the umbrella's marker does for a base PR. One
 * that could not be read has no preview and still opens. `children` replace
 * the default text, its number and "✓" once it is merged. `why`: the
 * description's words, for the preview's last line.
 */
export function BlockerLink({ pr, blocker, why, className, children }: { pr: PullRequest; blocker: PrRef; why?: string; className?: string; children?: ReactNode }) {
  const { prs, trackComments, onOpen } = useContext(PrsByUrlContext);
  const label = shortRef(blocker, pr.repo);
  const listed = prs.get(blocker.url.toLowerCase());
  const read = pr.blockerPrs?.find((b) => b.url === blocker.url);
  const view: LinkedPrView | null = listed
    ? viewOfPr(listed, trackComments)
    : read
      ? {
          ...read,
          state: read.state === "OPEN" ? undefined : read.state,
          accent: read.state === "MERGED" ? "border-l-violet-500" : "border-l-line-strong",
        }
      : null;
  const open = () => {
    if (listed) onOpen(listed);
    else window.api.openExternal(blocker.url).catch(() => {});
  };
  const merged = view?.state === "MERGED";
  const text = children ?? `${label}${merged ? " ✓" : ""}`;
  const cls = cn("shrink-0 hover:underline", className);
  if (!view) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          open();
        }}
        title={why ? `${why} · click to open ${label}` : `Open ${label}`}
        className={cls}
      >
        {text}
      </button>
    );
  }
  const hint = why
    ? `${why} · click to open ${label}`
    : merged
      ? "Merged, but the description still says to wait · click to open it"
      : view.state === "CLOSED"
        ? "Closed without a merge · click to open it"
        : `Waits for ${label} · click to open it`;
  return (
    <LinkedPrMarker target={view} listed={Boolean(listed)} hint={hint} title={`${label} · ${view.title}. ${hint}`} ariaLabel={`Waits for pull request ${label}`} onOpen={open} className={cls}>
      {text}
    </LinkedPrMarker>
  );
}

/** The Board card's line of every PR this one waits for; nothing when its description names none. */
export function BlockerLinks({ pr }: { pr: PullRequest }) {
  const refs = blockerRefs(pr);
  if (refs.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
      <span>Waits for</span>
      {refs.map((ref) => (
        <BlockerLink
          key={ref.url}
          pr={pr}
          blocker={ref}
          // The card says the hold in short: its whole condition is here.
          why={pr.mergeHold != null && pr.mergeHoldPrs?.some((h) => h.url === ref.url) ? mergeHoldLabel(pr.mergeHold) : undefined}
          className="rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-medium text-amber-700 dark:text-amber-300" />
      ))}
    </div>
  );
}
