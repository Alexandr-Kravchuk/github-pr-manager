/**
 * How a Jira-keyed group heading is built: which key a PR clusters under, and
 * what the heading above that cluster says.
 *
 * Its own module, and deliberately free of `node:` builtins, because the
 * renderer value-imports it (see the carve-out rule in AGENTS.md and the guard
 * test in `tests/run-tests.cjs`). Living here rather than as closures inside
 * `App.tsx`'s grouping memo is what makes the rendered heading — the thing the
 * by-issue feature actually ships — testable without a DOM: the mode branching
 * and the fallback to a bare key are decisions, not markup.
 */
import type { PullRequest } from "./types";

/**
 * The two grouping modes that cluster by a Jira key (as opposed to by repo, or
 * not at all): the PR's own issue, or the parent task Jira resolved for it.
 */
export type IssueGroupMode = "issue" | "parent";

/**
 * The key a PR clusters under in this mode — its own issue key, or the parent
 * task's. Null when the PR has none, which is what puts it in the "Other"
 * bucket rather than in a group of its own.
 */
export function groupKeyOf(pr: PullRequest, mode: IssueGroupMode): string | null {
  return mode === "parent" ? pr.parentKey : pr.issueKey;
}

/**
 * The Jira summary that titles this mode's heading, as carried by one PR. Null
 * whenever Jira didn't resolve one — not configured, key unknown to it, or the
 * pass failed — which is the ordinary case the heading has to survive.
 */
export function groupSummaryOf(pr: PullRequest, mode: IssueGroupMode): string | null {
  return mode === "parent" ? pr.parentSummary : pr.issueSummary;
}

/**
 * The heading for one cluster: `"ENG-93374 · Retry transient network errors"`,
 * or the bare key when Jira resolved no summary for it. The key always leads —
 * it is what the user searched for and what the cards' badges show — and a
 * summary only ever appends to it.
 *
 * Reads the whole cluster and takes the first non-empty summary rather than
 * `prs[0]`'s. Today the two agree: every PR under one key is written from one
 * Jira lookup in one pass. Scanning costs nothing at cluster sizes and keeps the
 * heading right without depending on that.
 */
export function groupLabel(key: string, prs: PullRequest[], mode: IssueGroupMode): string {
  // A "parent" cluster can hold PRs whose own issue IS the key (a task next to
  // its subtasks' PRs, or a task with no parent), or whose epic is the key two
  // levels up (a subtask), so the key's summary may come from any of the three.
  const summary =
    mode === "parent"
      ? prs
          .map((pr) =>
            pr.parentKey === key
              ? pr.parentSummary
              : pr.issueKey === key
                ? pr.issueSummary
                : pr.grandparentKey === key
                  ? pr.grandparentSummary
                  : null,
          )
          .find((s): s is string => Boolean(s))
      : prs.map((pr) => groupSummaryOf(pr, mode)).find((s): s is string => Boolean(s));
  return summary ? `${key} · ${summary}` : key;
}

/**
 * The "group by parent task" key of every PR, keyed by PR id — the top of the
 * Jira hierarchy its issue shares with the other PRs on the board.
 *
 * Grouping by `parentKey` alone missed three cases, all seen on the board:
 *  - a PR on a task with no parent (ENG-83724 "Code designer": five PRs, one
 *    key) had no parent key at all and fell into "Other";
 *  - a PR on a task sat apart from the PRs on that task's subtasks — the
 *    subtasks' parent is the task, while the task's parent is its epic;
 *  - a subtask whose task has no PR of its own (ENG-104627 under ENG-103702)
 *    never reached the epic its sibling tasks' PRs cluster under — nothing on
 *    the board linked the task to the epic, so the enricher now resolves that
 *    link as `grandparentKey`.
 * So each PR links its issue to its parent and, for a subtask, that parent to
 * the epic; PRs that share any key end up in one cluster, and the cluster is named after its top key: the one with no
 * parent inside the cluster. Jira gives each issue one parent, so a cluster has
 * exactly one such key. A PR with no issue key has no group (null).
 */
export function parentGroupKeys(prs: PullRequest[]): Map<string, string | null> {
  const up = new Map<string, string>(); // union-find over issue keys
  const find = (k: string): string => {
    let root = k;
    while (up.get(root) !== root) root = up.get(root) as string;
    up.set(k, root);
    return root;
  };
  const add = (k: string) => {
    if (!up.has(k)) up.set(k, k);
  };
  const parentOf = new Map<string, string>();
  const link = (child: string, parent: string) => {
    add(parent);
    parentOf.set(child, parent);
    const a = find(child);
    const b = find(parent);
    if (a !== b) up.set(a, b);
  };
  for (const pr of prs) {
    if (!pr.issueKey) continue;
    add(pr.issueKey);
    if (pr.parentKey) {
      link(pr.issueKey, pr.parentKey);
      if (pr.grandparentKey) link(pr.parentKey, pr.grandparentKey);
    }
  }
  // The top key of each cluster: the one whose parent is not in it.
  const top = new Map<string, string>();
  for (const k of up.keys()) {
    const p = parentOf.get(k);
    if (!p || find(p) !== find(k)) top.set(find(k), k);
  }
  const out = new Map<string, string | null>();
  for (const pr of prs) out.set(pr.id, pr.issueKey ? (top.get(find(pr.issueKey)) ?? null) : null);
  return out;
}

/**
 * The task between a PR and the cluster it sits in, for the card to name —
 * the heading says the epic, the badge says the subtask, and without this the
 * task they belong to (ENG-103702, "footer…") is said nowhere. Null when the
 * heading already is that task, the PR is on the task itself, or the PR is not
 * in a "parent" cluster (`groupKey` null).
 */
export function hiddenParentOf(
  pr: PullRequest,
  groupKey: string | null,
): { key: string; summary: string | null } | null {
  if (!groupKey || !pr.parentKey) return null;
  if (groupKey === pr.parentKey || groupKey === pr.issueKey) return null;
  return { key: pr.parentKey, summary: pr.parentSummary };
}

/** Which stack a PR is in — stack numbers are per repository. Null outside one. */
function stackKeyOf(pr: PullRequest): string | null {
  return pr.stack ? `${pr.hostLabel}/${pr.repo}#${pr.stack.number}` : null;
}

/** A branch of one repository on one host — what a base ref and a head ref meet on. */
function branchKey(pr: PullRequest, branch: string): string {
  return `${pr.hostLabel}/${pr.repo}@${branch}`;
}

/**
 * Hand-made stacks: for every PR outside a native stack whose base is not the
 * default branch, the listed PR whose head branch is that base — the PR it
 * waits for. A stack built by opening each PR on the previous one's branch is
 * invisible to GitHub's `stack` field (creatio.ghe.com has no such field at
 * all), so the umbrella alone said "based on some branch" and never which PR.
 * Keyed by PR id. A PR whose base branch has no open PR in the list (the epic's
 * feature branch, or a PR filtered out of the snapshot) has no entry.
 */
export function basePrIndex(prs: readonly PullRequest[]): Map<string, PullRequest> {
  const byHead = new Map<string, PullRequest>();
  for (const pr of prs) if (pr.headRefName) byHead.set(branchKey(pr, pr.headRefName), pr);
  const out = new Map<string, PullRequest>();
  for (const pr of prs) {
    if (pr.stack || pr.baseIsDefaultBranch !== false || !pr.baseRefName) continue;
    const base = byHead.get(branchKey(pr, pr.baseRefName));
    if (base && base.id !== pr.id) out.set(pr.id, base);
  }
  return out;
}

/**
 * Puts the PRs of one stack next to each other, bottom first, at the place
 * where the list's ordering put the first of them. Every other PR keeps its
 * position. Applied before grouping and again after a group's numeric sort
 * under "By name", so that sort cannot split or reverse a stack.
 *
 * Two kinds of stack: a native GitHub stack, ordered by its positions, and a
 * hand-made one (`basePrIndex`), ordered by walking from the PR on a branch
 * with no listed PR under it up through the PRs based on each one — depth
 * first, so a PR's own successors follow it before a sibling's.
 */
export function orderStacks(prs: PullRequest[]): PullRequest[] {
  const byStack = new Map<string, PullRequest[]>();
  for (const pr of prs) {
    const key = stackKeyOf(pr);
    if (!key) continue;
    const list = byStack.get(key);
    if (list) list.push(pr);
    else byStack.set(key, [pr]);
  }

  // Hand-made chains: each PR's bottom-most listed ancestor, and the PRs that
  // sit directly on each PR in list order.
  const basePr = basePrIndex(prs);
  const above = new Map<string, PullRequest[]>();
  for (const pr of prs) {
    const base = basePr.get(pr.id);
    if (!base) continue;
    const list = above.get(base.id);
    if (list) list.push(pr);
    else above.set(base.id, [pr]);
  }
  const rootOf = (pr: PullRequest): PullRequest => {
    const seen = new Set<string>([pr.id]);
    let cur = pr;
    for (let next = basePr.get(cur.id); next && !seen.has(next.id); next = basePr.get(cur.id)) {
      seen.add(next.id);
      cur = next;
    }
    return cur;
  };
  const chainOf = (root: PullRequest): PullRequest[] => {
    const out: PullRequest[] = [];
    const seen = new Set<string>();
    const walk = (pr: PullRequest): void => {
      if (seen.has(pr.id)) return;
      seen.add(pr.id);
      out.push(pr);
      for (const up of above.get(pr.id) ?? []) walk(up);
    };
    walk(root);
    return out;
  };

  if (byStack.size === 0 && basePr.size === 0) return prs;
  const out: PullRequest[] = [];
  const placed = new Set<string>();
  const placedPrs = new Set<string>();
  for (const pr of prs) {
    if (placedPrs.has(pr.id)) continue;
    const key = stackKeyOf(pr);
    if (key) {
      if (placed.has(key)) continue;
      placed.add(key);
      const members = byStack.get(key) ?? [];
      out.push(...[...members].sort((a, b) => (a.stack?.position ?? 0) - (b.stack?.position ?? 0)));
      continue;
    }
    if (!basePr.has(pr.id) && !above.has(pr.id)) {
      out.push(pr);
      continue;
    }
    for (const member of chainOf(rootOf(pr))) {
      // A native-stack PR under a hand-made one is placed with its own stack.
      if (placedPrs.has(member.id) || member.stack) continue;
      placedPrs.add(member.id);
      out.push(member);
    }
  }
  return out;
}

/**
 * The tooltip on a hand-made stacked PR's marker: the PR under it when the list
 * has one, the bare base branch otherwise.
 */
export function basePrTitle(pr: PullRequest, base: PullRequest | undefined): string {
  if (!base) return `Based on ${pr.baseRefName}, not on the default branch`;
  return `Based on #${base.number} · ${base.title} (${pr.baseRefName}). Merge #${base.number} first — click to open it`;
}

/** Where the PR an "on #N" marker names is, as the user sees the list now. */
export type LinkedPrPlace = "visible" | "above" | "below" | "absent";

/**
 * Decides whether the marker's own outline is enough or a preview has to show
 * the PR: `rects` are the vertical extents of its rendered cards (none when a
 * filter or a collapsed group keeps it out of the list), `viewTop`/`viewBottom`
 * the part of the window the list is visible in — below the sticky header. A
 * card counts as visible when any of it is in that band.
 */
export function linkedPrPlace(
  rects: readonly { top: number; bottom: number }[],
  viewTop: number,
  viewBottom: number,
): LinkedPrPlace {
  if (rects.length === 0) return "absent";
  if (rects.some((r) => r.bottom > viewTop && r.top < viewBottom)) return "visible";
  return rects.every((r) => r.bottom <= viewTop) ? "above" : "below";
}

/** The tooltip on a PR's stack badge. */
export function stackTitle(pr: PullRequest): string {
  if (!pr.stack) return "";
  const { number, position, size, bottom } = pr.stack;
  const where = `Stack #${number}: ${position} of ${size}, counted from the base branch`;
  return bottom
    ? `${where}. GitHub merges only the bottom PR — this one waits for #${bottom.number}`
    : `${where}. This is the bottom PR — GitHub merges it first`;
}

/** Every way the Roomy/Compact list can be grouped, at either level. */
export type GroupMode = "none" | "repo" | "issue" | "parent";

export const GROUP_MODES: readonly GroupMode[] = ["none", "repo", "issue", "parent"];

/** Group bucket key for PRs that don't belong to a multi-PR issue cluster. */
export const OTHER_GROUP_KEY = "￿__other";

/** A rendered group of PR cards, possibly split into subgroups. */
export interface PrGroup {
  /**
   * What the group is: the `host/repo`, the Jira key, or `OTHER_GROUP_KEY`.
   * A Jira-keyed heading's Claude button and the cards' parent hint read it.
   */
  key: string;
  /**
   * Stable identity for the collapse state: the key for a top-level group,
   * `<parent id>›<key>` for a subgroup, since one Jira key or one repo can be
   * a subgroup of several groups and each folds on its own.
   */
  id: string;
  /** Heading text — the repo name, the issue key (with its summary), or "Other". */
  label: string;
  /** Null for issue groups (they may span repos). */
  hostLabel: string | null;
  /** How this level was grouped, so the heading knows what its key means. */
  mode: Exclude<GroupMode, "none">;
  prs: PullRequest[];
  /** The `then by` split, only when it yields two or more subgroups. */
  subgroups?: PrGroup[];
}

/**
 * Groups the list (already in display order) by `mode`, and each group again
 * by `thenBy`. Group order is the order of each group's first PR, so the group
 * holding your most important PR under the active sort leads.
 *
 * Issue / parent modes cluster only keys with 2+ PRs; the rest collapses into
 * one "Other" bucket instead of a forest of one-card groups. The parent keys
 * come from the whole list even for a subgroup: the Jira hierarchy that links
 * a PR to its epic may run through a PR in another repository.
 *
 * A split that yields a single subgroup (every PR in "Other", or all under one
 * key) adds a heading and says nothing, so the group stays flat. `thenBy` equal
 * to `mode` is no split. `byNumber` orders each leaf by PR number (the "By
 * name" sort), with stacks kept bottom-first.
 */
export function groupPrs(
  prs: PullRequest[],
  mode: GroupMode,
  thenBy: GroupMode = "none",
  byNumber = false,
): PrGroup[] | null {
  if (mode === "none") return null;
  const parentKeys = mode === "parent" || thenBy === "parent" ? parentGroupKeys(prs) : null;
  const leaf = (list: PullRequest[]) =>
    byNumber ? orderStacks([...list].sort((a, b) => a.number - b.number)) : list;
  const top = clusterBy(prs, mode, parentKeys, "");
  return top.map((g) => {
    const sub = thenBy !== "none" && thenBy !== mode ? clusterBy(g.prs, thenBy, parentKeys, `${g.id}›`) : [];
    if (sub.length < 2) return { ...g, prs: leaf(g.prs) };
    return { ...g, prs: leaf(g.prs), subgroups: sub.map((s) => ({ ...s, prs: leaf(s.prs) })) };
  });
}

function clusterBy(
  prs: PullRequest[],
  mode: Exclude<GroupMode, "none">,
  parentKeys: Map<string, string | null> | null,
  idPrefix: string,
): PrGroup[] {
  if (mode === "repo") {
    const map = new Map<string, PrGroup>();
    for (const pr of prs) {
      const key = `${pr.hostLabel}/${pr.repo}`;
      const g = map.get(key);
      if (g) g.prs.push(pr);
      else map.set(key, { key, id: idPrefix + key, label: pr.repo, hostLabel: pr.hostLabel, mode, prs: [pr] });
    }
    return [...map.values()];
  }
  const keyOf = (p: PullRequest) =>
    mode === "parent" ? (parentKeys?.get(p.id) ?? null) : groupKeyOf(p, mode);
  const byKey = new Map<string, PullRequest[]>();
  for (const pr of prs) {
    const k = keyOf(pr);
    if (!k) continue;
    const list = byKey.get(k);
    if (list) list.push(pr);
    else byKey.set(k, [pr]);
  }
  const multi = new Set([...byKey].filter(([, list]) => list.length >= 2).map(([k]) => k));
  const clusters: PrGroup[] = [...multi].map((key) => {
    const list = byKey.get(key) ?? [];
    return { key, id: idPrefix + key, label: groupLabel(key, list, mode), hostLabel: null, mode, prs: list };
  });
  const other = prs.filter((p) => {
    const k = keyOf(p);
    return !k || !multi.has(k);
  });
  if (other.length > 0) {
    clusters.push({ key: OTHER_GROUP_KEY, id: idPrefix + OTHER_GROUP_KEY, label: "Other", hostLabel: null, mode, prs: other });
  }
  return clusters;
}

/**
 * What a pick in the Grouping select sets: a plain mode is the first level, a
 * `then:` mode the second. Anything else (a stale or garbled value) sets nothing.
 */
export function groupSelectChoice(value: string): { groupBy: GroupMode } | { thenBy: GroupMode } | null {
  const then = value.startsWith("then:");
  const mode = then ? value.slice(5) : value;
  if (!(GROUP_MODES as readonly string[]).includes(mode)) return null;
  return then ? { thenBy: mode as GroupMode } : { groupBy: mode as GroupMode };
}

/**
 * The grouping once Jira's status is known: "parent task" needs Jira, so with
 * Jira not configured the first level falls back to repo and the second to
 * none. `jiraConfigured` is undefined until the status loads — a saved
 * "parent" must survive the start, so nothing changes then.
 */
export function groupingForJira(
  groupBy: GroupMode,
  thenBy: GroupMode,
  jiraConfigured: boolean | undefined,
): { groupBy: GroupMode; thenBy: GroupMode } {
  if (jiraConfigured !== false) return { groupBy, thenBy };
  return {
    groupBy: groupBy === "parent" ? "repo" : groupBy,
    thenBy: thenBy === "parent" ? "none" : thenBy,
  };
}

/** A PR is folded away when any group it sits in (its group or its subgroup) is collapsed. */
export function isFolded(groupKeys: readonly string[], collapsed: ReadonlySet<string>): boolean {
  return groupKeys.some((k) => collapsed.has(k));
}

/**
 * The collapsed set with every one of `keys` opened. The same set comes back
 * when none of them was collapsed, so React skips the re-render.
 */
export function expandKeys(collapsed: ReadonlySet<string>, keys: readonly string[]): ReadonlySet<string> {
  if (!isFolded(keys, collapsed)) return collapsed;
  const next = new Set(collapsed);
  for (const k of keys) next.delete(k);
  return next;
}

/** The most folded groups remembered; the oldest go first. */
const MAX_FOLDED_GROUPS = 300;

/**
 * The folded groups saved with the view preferences. Never checked against the
 * groups on screen: there are none before the first snapshot, a filter hides
 * some, and a repository with no PR today has one tomorrow. The cap is what
 * keeps the list from growing for good.
 */
export function parseFoldedGroups(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === "string" && v !== ""))].slice(-MAX_FOLDED_GROUPS);
}
