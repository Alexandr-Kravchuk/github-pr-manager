import { useLayoutEffect, useRef, type ReactNode } from "react";

import { jiraBrowseUrl } from "../../../shared/issue-key";
import { hiddenParentOf } from "../../../shared/pr-group";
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

/** One side in a line: links to its PRs that have no card here. The cards below speak for themselves. */
function SideLine({ label, side }: { label: string; side: TaskSide }) {
  const rest = side.merged.slice(MERGED_SHOWN);
  const empty = side.prs.length + side.open.length + side.merged.length === 0;
  const open = [
    { word: "open", prs: side.open.filter((pr) => !pr.viewerApproved) },
    { word: "open, approved by you", prs: side.open.filter((pr) => pr.viewerApproved) },
  ].filter((g) => g.prs.length > 0);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-subtle">
      <span className="font-semibold text-fg-muted">{label}</span>
      {empty && <span>none</span>}
      {open.map((g) => (
        <span key={g.word} title="Open, not in this list" className="inline-flex flex-wrap gap-x-1.5 text-amber-700 dark:text-amber-300">
          {g.prs.map((pr) => (
            <TaskPrLink key={pr.id} pr={pr} />
          ))}
          {g.word}
        </span>
      ))}
      {side.merged.length > 0 && (
        <span className="inline-flex flex-wrap gap-x-1.5">
          <span title="Merged" aria-label="Merged" className="text-violet-700 dark:text-violet-300">
            ✓
          </span>
          {side.merged.slice(0, MERGED_SHOWN).map((pr) => (
            <TaskPrLink key={pr.id} pr={pr} />
          ))}
          {rest.length > 0 && (
            <span title={rest.map((p) => `${p.repo} #${p.number} ${p.title}`).join("\n")}>+{rest.length}</span>
          )}
        </span>
      )}
    </div>
  );
}

/** A side that is only cards has nothing to say in a line of its own. */
function onlyCards(side: TaskSide): boolean {
  return side.prs.length > 0 && side.open.length + side.merged.length === 0;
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
 * The grid keeps its own height while the cards are measured without theirs: a
 * page that got shorter for that moment would scroll up and stay there.
 */
function useEvenCards() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid) return;
    const measure = () => {
      grid.style.minHeight = `${grid.offsetHeight}px`;
      grid.style.removeProperty("--task-card-h");
      let tallest = 0;
      for (const card of grid.querySelectorAll<HTMLElement>("[data-card-slot] > *")) {
        tallest = Math.max(tallest, card.offsetHeight);
      }
      grid.style.setProperty("--task-card-h", `${tallest}px`);
      grid.style.minHeight = "";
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
  parentGroupKey,
  jiraBaseUrl,
  renderCard,
}: {
  block: TaskBlock;
  /** The cluster's one block: three or more cards may go three in a row. */
  only: boolean;
  parentGroupKey: string | null;
  jiraBaseUrl: string | null;
  renderCard: (pr: PullRequest) => ReactNode;
}) {
  const { changes, tests } = block;
  const paired = changes.prs.length > 0 && tests.prs.length > 0;
  const cards = [...changes.prs, ...tests.prs];
  const jiraUrl = jiraBrowseUrl(jiraBaseUrl, block.key);
  // The task between this block's and the cluster's heading: the same for every
  // PR of the block, so it is said here once and not on each card.
  const parent = cards.map((pr) => hiddenParentOf(pr, parentGroupKey)).find((p) => p !== null);
  const parentUrl = parent ? jiraBrowseUrl(jiraBaseUrl, parent.key) : null;
  const parentLabel = parent ? (parent.summary ? `${parent.key} · ${parent.summary}` : parent.key) : "";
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
      <div className="min-w-0 px-0.5">
      <div className="flex min-w-0 items-center gap-2">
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
      {parent &&
        (parentUrl ? (
          <button
            type="button"
            onClick={() => window.api.openExternal(parentUrl).catch(() => {})}
            title={`Part of ${parentLabel} — open in Jira`}
            className="mt-1 block max-w-full truncate text-left text-xs text-fg-subtle hover:text-sky-600 hover:underline dark:hover:text-sky-300"
          >
            ↳ {parentLabel}
          </button>
        ) : (
          <div title={`Part of ${parentLabel}`} className="mt-1 truncate text-xs text-fg-subtle">
            ↳ {parentLabel}
          </div>
        ))}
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
            {!onlyCards(changes) && <SideLine label="Changes" side={changes} />}
            {!onlyCards(tests) && <SideLine label="Tests" side={tests} />}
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
  parentGroupKey,
  className,
  jiraBaseUrl,
  renderCard,
}: {
  prs: PullRequest[];
  taskPrs: readonly TaskPr[];
  parentGroupKey: string | null;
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
        <Block key={b.id} block={b} only={blocks.length === 1} parentGroupKey={parentGroupKey} jiraBaseUrl={jiraBaseUrl} renderCard={renderCard} />
      ))}
    </div>
  );
}
