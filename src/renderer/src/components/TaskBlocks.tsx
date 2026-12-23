import type { ReactNode } from "react";

import { jiraBrowseUrl } from "../../../shared/issue-key";
import { taskBlocks, type TaskBlock, type TaskSide } from "../../../shared/task-prs";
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
 * A card's place: the card stretches to its row's height, but no further than a
 * card with two rows of pills, so one card beside two stacked ones isn't left
 * half empty. A card whose own content is taller keeps its full height: the
 * minimum has to be on the card itself, which clips its overflow and so would
 * shrink below its content, losing its title or its last line.
 */
const CARD_SLOT = "grid min-w-0 flex-auto *:max-h-[10.5rem] *:min-h-min";

/** A side's cards in a column: the places are capped like the cards, so spare height stays below them, not between them. */
const CARD_COLUMN = "flex flex-1 flex-col gap-2.5 *:max-h-[10.5rem] *:min-h-min";

/** Only a frame: a filled panel (`rounded-xl border-line`) under the cards is glass on glass in Glassmorphism, and washes them out. */
function Block({
  block,
  only,
  jiraBaseUrl,
  renderCard,
}: {
  block: TaskBlock;
  /** The cluster's one block takes the whole row. */
  only: boolean;
  jiraBaseUrl: string | null;
  renderCard: (pr: PullRequest) => ReactNode;
}) {
  const { changes, tests } = block;
  const paired = changes.prs.length > 0 && tests.prs.length > 0;
  const cards = [...changes.prs, ...tests.prs];
  const jiraUrl = jiraBrowseUrl(jiraBaseUrl, block.key);
  const slot = (pr: PullRequest) => (
    <div key={pr.id} className={CARD_SLOT}>
      {renderCard(pr)}
    </div>
  );
  const wide = only ? "col-span-full" : cards.length > 1 ? "md:col-span-2" : "";
  return (
    <section
      aria-label={block.key ?? undefined}
      className={cn("flex min-w-0 flex-col rounded-2xl border border-line p-2.5", wide)}
    >
      <div className="mb-1.5 flex min-w-0 items-center gap-2 px-0.5">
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
        <div className="grid flex-1 gap-2.5 md:grid-cols-2">
          {([["Changes", changes], ["Tests", tests]] as const).map(([label, side]) => (
            <div key={label} className="flex min-w-0 flex-col gap-2">
              <div className="px-0.5">
                <SideLine label={label} side={side} />
              </div>
              <div className={CARD_COLUMN}>{side.prs.map(slot)}</div>
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="mb-2 flex flex-wrap gap-x-5 gap-y-0.5 px-0.5">
            <SideLine label="Changes" side={changes} />
            <SideLine label="Tests" side={tests} />
          </div>
          <div className={cn("grid flex-1 gap-2.5", cards.length > 1 && "md:grid-cols-2", only && cards.length > 2 && "2xl:grid-cols-3")}>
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
  return (
    <div
      data-task-grid
      className={cn("grid grid-flow-row-dense gap-2.5 md:grid-cols-2 2xl:grid-cols-3 3xl:grid-cols-4 4xl:grid-cols-5", className)}
    >
      {blocks.map((b) => (
        <Block key={b.id} block={b} only={blocks.length === 1} jiraBaseUrl={jiraBaseUrl} renderCard={renderCard} />
      ))}
    </div>
  );
}
