import { useLayoutEffect, useRef, type ReactNode } from "react";

import { jiraBrowseUrl } from "../../../shared/issue-key";
import { blockPlaces, taskBlocks, type TaskBlock, type TaskSide } from "../../../shared/task-prs";
import type { PullRequest, TaskPr } from "../../../shared/types";
import { cn } from "../format";
import { JiraKeyPill } from "./card-controls";

/** Merged PRs named in a side's line; the rest are a count with their titles on hover. */
const MERGED_SHOWN = 5;

function TaskPrLink({ pr }: { pr: TaskPr }) {
  return (
    <button
      type="button"
      onClick={() => window.api.openExternal(pr.url).catch(() => {})}
      title={`${pr.repo} #${pr.number}\n${pr.title}`}
      className="tabular-nums text-violet-700 hover:underline dark:text-violet-300"
    >
      #{pr.number}
    </button>
  );
}

/** One side in a line: how many of its PRs are open here, and links to those that have no card. */
function SideLine({ label, side }: { label: string; side: TaskSide }) {
  const rest = side.merged.slice(MERGED_SHOWN);
  const empty = side.prs.length + side.open.length + side.merged.length === 0;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-subtle">
      <span className="font-semibold text-fg-muted">{label}</span>
      {empty && <span>none</span>}
      {side.prs.length > 0 && <span className="text-amber-700 dark:text-amber-300">{side.prs.length} open</span>}
      {side.open.map((pr) => (
        <span key={pr.id} className="inline-flex gap-1 text-amber-700 dark:text-amber-300">
          <TaskPrLink pr={pr} />
          {pr.viewerApproved ? "open, approved by you" : "open, not in this list"}
        </span>
      ))}
      {side.merged.length > 0 && (
        <>
          <span className="text-violet-700 dark:text-violet-300">✓ merged</span>
          {side.merged.slice(0, MERGED_SHOWN).map((pr) => (
            <TaskPrLink key={pr.id} pr={pr} />
          ))}
          {rest.length > 0 && (
            <span title={rest.map((p) => `${p.repo} #${p.number} ${p.title}`).join("\n")}>+{rest.length}</span>
          )}
        </>
      )}
    </div>
  );
}

/**
 * A card's place. Every card of a cluster is as tall as its tallest one
 * (`useEvenCards`), the stacked ones too. `min-h` goes on the card itself, so a
 * card that grows before the next measuring still shows all of its content.
 */
const CARD_SLOT = "grid min-w-0 *:min-h-[var(--task-card-h,0px)]";

/**
 * The gap between a block's card columns: the grid's own gap (0.625rem) plus
 * the padding and border of two frames, which is what lies between the cards of
 * two neighbouring blocks. With it a card is as wide in a wide block as in a
 * narrow one, and stands in the grid's own column.
 */
const CARD_COLUMN_GAP = "gap-x-[calc(1.875rem+2px)]";

/**
 * Sets `--task-card-h` on the cluster's grid to its tallest card's own height.
 * CSS can't: the cards sit in different rows and blocks. Measured again when
 * the cards' content changes (a card also re-renders by itself, on a session or
 * the agent), and when the grid's width, the look or a loaded font rewraps the
 * pills. No observer sees the height set here, so it can't set itself off.
 */
function useEvenCards() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid) return;
    const measure = () => {
      grid.style.removeProperty("--task-card-h");
      let tallest = 0;
      for (const card of grid.querySelectorAll<HTMLElement>("[data-card-slot] > *")) {
        tallest = Math.max(tallest, card.offsetHeight);
      }
      grid.style.setProperty("--task-card-h", `${tallest}px`);
    };
    measure();
    const content = new MutationObserver(measure);
    content.observe(grid, { childList: true, characterData: true, subtree: true });
    const look = new MutationObserver(measure);
    look.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ui"] });
    document.fonts.addEventListener("loadingdone", measure);
    let width = grid.clientWidth;
    const size = new ResizeObserver(() => {
      if (grid.clientWidth === width) return;
      width = grid.clientWidth;
      measure();
    });
    size.observe(grid);
    return () => {
      content.disconnect();
      look.disconnect();
      document.fonts.removeEventListener("loadingdone", measure);
      size.disconnect();
    };
  }, []);
  return ref;
}

/** Only a frame: a filled panel (`rounded-xl border-line`) under the cards is glass on glass in Glassmorphism, and washes them out. */
function Block({
  block,
  only,
  jiraBaseUrl,
  renderCard,
}: {
  block: TaskBlock;
  /** The cluster's one block: three or more cards may go three in a row. */
  only: boolean;
  jiraBaseUrl: string | null;
  renderCard: (pr: PullRequest) => ReactNode;
}) {
  const { changes, tests } = block;
  const paired = changes.prs.length > 0 && tests.prs.length > 0;
  const cards = [...changes.prs, ...tests.prs];
  const jiraUrl = jiraBrowseUrl(jiraBaseUrl, block.key);
  const slot = (pr: PullRequest) => (
    <div key={pr.id} data-card-slot className={CARD_SLOT}>
      {renderCard(pr)}
    </div>
  );
  const places = blockPlaces(block, only);
  const wide = cn(places > 1 && "md:col-span-2", places > 2 && "2xl:col-span-3");
  return (
    <section
      aria-label={block.key ?? undefined}
      className={cn("row-span-3 mb-2.5 grid min-w-0 grid-rows-subgrid gap-y-1.5 rounded-2xl border border-line p-2.5", wide)}
    >
      <div className="flex min-w-0 items-center gap-2 px-0.5">
        {block.key &&
          (jiraUrl ? (
            <JiraKeyPill issueKey={block.key} url={jiraUrl} />
          ) : (
            <span className="shrink-0 text-xs font-medium text-fg-muted">{block.key}</span>
          ))}
        <h4 className="min-w-0 flex-1 truncate text-sm font-semibold text-fg-secondary" title={block.summary ?? undefined}>
          {block.summary}
        </h4>
        {block.status && (
          <span className="shrink-0 rounded bg-elevated px-1.5 py-0.5 text-[11px] text-fg-muted" title="Status in Jira">
            {block.status}
          </span>
        )}
      </div>
      {paired ? (
        <div className={cn("row-span-2 grid gap-y-1.5 md:grid-cols-2 md:grid-rows-subgrid", CARD_COLUMN_GAP)}>
          {([["Changes", changes], ["Tests", tests]] as const).map(([label, side]) => (
            <div key={label} className="row-span-2 grid min-w-0 grid-rows-subgrid">
              <div className="px-0.5">
                <SideLine label={label} side={side} />
              </div>
              <div className="flex flex-col gap-2.5">{side.prs.map(slot)}</div>
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap content-start gap-x-5 gap-y-0.5 px-0.5">
            <SideLine label="Changes" side={changes} />
            <SideLine label="Tests" side={tests} />
          </div>
          <div className={cn("grid content-start gap-y-2.5", CARD_COLUMN_GAP, places > 1 && "md:grid-cols-2", places > 2 && "2xl:grid-cols-3")}>
            {cards.map(slot)}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * Roomy's grid inside a "group by parent task" cluster: a block per Jira task.
 * A task with open changes and open tests takes two places, side by side.
 * Dense, so a one-place block fills the gap a wide one leaves at a row's end.
 * A block spans three shared rows (title, sides' lines, cards), so a second
 * line of sides in one block doesn't make its cards start lower than its
 * neighbour's; the gap between blocks is their bottom margin.
 */
export function TaskBlocks({
  prs,
  taskPrs,
  className,
  jiraBaseUrl,
  renderCard,
}: {
  prs: PullRequest[];
  taskPrs: readonly TaskPr[];
  className?: string;
  jiraBaseUrl: string | null;
  renderCard: (pr: PullRequest) => ReactNode;
}) {
  const blocks = taskBlocks(prs, taskPrs);
  const grid = useEvenCards();
  return (
    <div
      ref={grid}
      data-task-grid
      className={cn("grid grid-flow-row-dense gap-x-2.5 md:grid-cols-2 2xl:grid-cols-3 3xl:grid-cols-4 4xl:grid-cols-5", className)}
    >
      {blocks.map((b) => (
        <Block key={b.id} block={b} only={blocks.length === 1} jiraBaseUrl={jiraBaseUrl} renderCard={renderCard} />
      ))}
    </div>
  );
}
