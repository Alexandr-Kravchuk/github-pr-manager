import { waitsForLabel } from "../../../shared/pr-dependency";
import type { PullRequest } from "../../../shared/types";
import { cn } from "../format";

/**
 * A PR its description says to merge after another one ("Merge after #4620")
 * while that one is still open: GitHub calls it CLEAN, so this is the only
 * place the card says why it is not "Ready to merge". A click opens the first
 * PR it waits for. `variant`: the card's pill, the tile's glyph, the Cozy cell.
 */
export function WaitsForBadge({ pr, variant, className }: { pr: PullRequest; variant: "pill" | "glyph" | "cell"; className?: string }) {
  const refs = pr.waitsForPrs ?? [];
  if (refs.length === 0) return null;
  const label = waitsForLabel(pr);
  const title = `Its description says to merge ${label} first — not ready to merge until ${refs.length === 1 ? "it is" : "they are"} merged. Click to open ${refs.length === 1 ? "it" : refs[0].repo === pr.repo ? `#${refs[0].number}` : `${refs[0].repo}#${refs[0].number}`}.`;
  const open = (e: React.MouseEvent) => {
    e.stopPropagation();
    window.api.openExternal(refs[0].url).catch(() => {});
  };
  return (
    <button
      type="button"
      onClick={open}
      title={title}
      className={cn(
        "shrink-0 text-amber-700 dark:text-amber-300",
        variant === "pill" && "inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-xs font-medium hover:bg-amber-500/25",
        variant === "cell" && "hover:underline",
        className,
      )}
    >
      {variant === "glyph" ? "⏸" : `⏸ ${variant === "pill" ? "Waits for " : ""}${label}`}
    </button>
  );
}
