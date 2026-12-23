/**
 * Task blocks: inside a "group by parent task" cluster, the PRs of one Jira
 * task shown together — its changes and its tests — with the task's PRs that
 * have no card here (already merged, or open but not in your list) named in
 * one line each side.
 *
 * Free of `node:` builtins: the renderer value-imports it (see the carve-out
 * rule in AGENTS.md).
 */
import { ISSUE_KEY_PATTERN } from "./issue-key";
import { orderStacks } from "./pr-group";
import type { PullRequest, TaskPr } from "./types";

const TITLE_KEY_RE = new RegExp(`\\b(${ISSUE_KEY_PATTERN})\\b`);

/**
 * The task a PR title names: its first key, as `parseIssueKey` reads a listed
 * PR's. GitHub's title search also finds near misses (ENG-106658 for
 * ENG-106659), so every result is read again with this.
 */
export function titleIssueKey(title: string): string | null {
  return title.match(TITLE_KEY_RE)?.[1] ?? null;
}

/** Keys in one search: GitHub takes a bounded number of terms per query. */
export const TASK_KEYS_PER_SEARCH = 10;

/** The advanced-search query for the PRs whose title names any of `keys`, in any of `orgs`. */
export function taskPrsQuery(orgs: readonly string[], keys: readonly string[]): string {
  const anyOf = (terms: string[]) => (terms.length === 1 ? terms[0] : `(${terms.join(" OR ")})`);
  return [
    // Leaves out the closed-unmerged ones, which would only fill the page.
    "is:pr (is:open OR is:merged) in:title",
    anyOf(keys.map((k) => `"${k}"`)),
    anyOf(orgs.map((o) => `org:${o}`)),
    "sort:updated-desc",
  ].join(" ");
}

/** A repository of tests: "tests", "test" or "e2e" as a word of its name (creatio-playwright-tests, api-tests). */
const TEST_REPO_RE = /(^|[-_.])(tests?|e2e)([-_.]|$)/i;
/** A conventional-commit test title, after a leading issue key: "test(excel-import): …", "ENG-1: test: …". */
const TEST_TITLE_RE = new RegExp(`^\\s*(?:#?\\[?${ISSUE_KEY_PATTERN}\\]?[\\s:–-]*)?tests?(\\([^)]*\\))?!?:`, "i");

/** Whether a PR carries a task's tests rather than its changes. */
export function isTestPr(pr: { repo: string; title: string }): boolean {
  return TEST_REPO_RE.test(pr.repo.split("/").pop() ?? "") || TEST_TITLE_RE.test(pr.title);
}

/** One side of a task block. */
export interface TaskSide {
  /** The PRs with a card here, in the list's order. */
  prs: PullRequest[];
  /** The task's other open PRs: not on the dashboard, filtered out, or in another group. */
  open: TaskPr[];
  merged: TaskPr[];
}

export interface TaskBlock {
  /** The issue key, or the PR's id for a PR without one. */
  id: string;
  key: string | null;
  summary: string | null;
  /** Jira's status name ("Code Review"), when Jira gave one. */
  status: string | null;
  changes: TaskSide;
  tests: TaskSide;
}

const emptySide = (): TaskSide => ({ prs: [], open: [], merged: [] });

/**
 * The blocks of one cluster, `prs` in display order. A block stands where its
 * first PR does, so the sort orders tasks as it orders groups.
 */
export function taskBlocks(prs: readonly PullRequest[], taskPrs: readonly TaskPr[]): TaskBlock[] {
  const blocks = new Map<string, TaskBlock>();
  for (const pr of prs) {
    const id = pr.issueKey ?? pr.id;
    let block = blocks.get(id);
    if (!block) {
      block = { id, key: pr.issueKey, summary: null, status: null, changes: emptySide(), tests: emptySide() };
      blocks.set(id, block);
    }
    block.summary ??= pr.issueSummary;
    block.status ??= pr.issueStatus ?? null;
    (isTestPr(pr) ? block.tests : block.changes).prs.push(pr);
  }
  const shown = new Set(prs.map((p) => p.id));
  for (const t of taskPrs) {
    const block = blocks.get(t.issueKey);
    if (!block || shown.has(t.id)) continue;
    const side = isTestPr(t) ? block.tests : block.changes;
    (t.merged ? side.merged : side.open).push(t);
  }
  return [...blocks.values()];
}

/**
 * The blocks' PRs one after another, changes before tests — Compact's order,
 * which draws no blocks. A stack still reads bottom-up as one run, also across
 * tasks or from tests to changes: that is the order it merges in.
 */
export function byTask(prs: readonly PullRequest[]): PullRequest[] {
  return orderStacks(taskBlocks(prs, []).flatMap((b) => [...b.changes.prs, ...b.tests.prs]));
}

/**
 * What a block says of an open PR it has no card for. `listed` holds the ids of
 * every PR on screen, not this block's alone: grouped by repo first, a task's
 * tests have their card under another repository.
 */
export function openNote(pr: TaskPr, listed: ReadonlySet<string>): string {
  if (listed.has(pr.id)) return "open, in another group";
  return pr.viewerApproved ? "open, approved by you" : "open, not in this list";
}

/** How many merged PRs the tasks of `prs` have. */
export function mergedCount(prs: readonly PullRequest[], taskPrs: readonly TaskPr[]): number {
  return taskBlocks(prs, taskPrs).reduce((n, b) => n + b.changes.merged.length + b.tests.merged.length, 0);
}
