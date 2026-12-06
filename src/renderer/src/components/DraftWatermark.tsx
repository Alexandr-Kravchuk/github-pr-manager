import type { PullRequest } from "../../../shared/types";

/** A diagonal hatch behind a draft PR's card or tile: readable at a glance in a
 *  grid of cards, while the content above it stays untouched. Static — no
 *  animation (see the renderer's no-infinite-animation rule). */
export function DraftWatermark({ pr, size = "card" }: { pr: PullRequest; size?: "card" | "tile" }) {
  if (!pr.isDraft) return null;
  return (
    <div aria-hidden className={`draft-watermark draft-watermark-${size}`} />
  );
}
