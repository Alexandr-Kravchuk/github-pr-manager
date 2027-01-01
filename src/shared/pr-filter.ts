import type { PrRole, PullRequest } from "./types";

/**
 * The dashboard's view-filter logic, kept pure so it can be unit-tested.
 *
 * Three kinds of chips sit in the Filters row and they behave differently:
 *
 * - **source** chips (`Needs attention`, `Failing CI`, `New comments`,
 *   `Ready to merge`, `No reviews yet`) each name a set of PRs, and the active
 *   ones are OR-ed: a PR is in the list when it belongs to ANY of them, so
 *   `Needs attention` + `Ready to merge` shows both piles instead of their
 *   (usually empty) intersection. No source active means the baseline: every PR.
 *   They were an AND until the union replaced it — an AND made most pairs
 *   render nothing and, worse, made the second chip unclickable, because its
 *   badge counted the intersection and hit 0. `New comments` is the one chip
 *   the renderer may not render at all: with the `trackComments` setting off,
 *   `hasNewActivity` is never set (see `applyActivity`), so the chip is removed
 *   and `newOnly` reset rather than left as a source that would match nothing;
 * - the **exclude** chip (`Hide my approvals`) applies on top of that union: it
 *   takes a category OFF the board rather than contributing one. It isn't a
 *   sixth source because "show me what I approved" is not what anyone wants
 *   from it — see `isFinishedApproval`;
 * - **reveal** chips (`Drafts`, `Ignored`) un-hide a category that is hidden by
 *   default. They ADD to the list. Ignoring outranks being a draft: an ignored
 *   draft belongs to `Ignored` alone, so `Drafts` never brings back a PR you
 *   muted — see `isRevealed`. (Requiring BOTH chips, the rule before an OR,
 *   made a live `Drafts (2)` / `Ignored (2)` pair show zero cards; the OR then
 *   let `Drafts` surface muted drafts.) Each reveal chip also has an `only`
 *   half (`revealOnly`): instead of adding its category it shows that category
 *   alone — every other PR is hidden, and the other narrowing still applies.
 *   One category at a time (a single key, so "only both" can't be stored), and
 *   ignoring still outranks being a draft: `only` drafts leaves out ignored
 *   drafts, `only` ignored takes ignored drafts in;
 *
 * `role`, `host`, `author` and `search` are plain narrowing gates: they apply to
 * whatever the sources produced, so a source never smuggles a PR past them.
 *
 * Chip badges are facet counts (`sourceFacetCount` / `revealDelta` /
 * `revealOnlyCount` / `excludeDelta`). A source badge is the size of that source within the
 * non-source narrowing (role / host / author / search / the reveal gate), so it is
 * unaffected by which sibling sources are on — the property that keeps every
 * source clickable while another one is active. The two delta badges answer
 * "what does clicking change", rows added or taken away, so they can never
 * advertise a change the click won't make.
 *
 * Kept free of `node:` builtins — unlike the rest of `shared`, which is why this
 * is one of the two modules the renderer value-imports — so it bundles into the
 * renderer AND is unit-testable via the Node runner against `dist/main/shared`.
 *
 * Chip flags are passed as a named state object, never as positional booleans:
 * they are all `boolean`, so a swapped pair would type-check and silently invert
 * the behavior.
 */

/**
 * A role segment: `All`, one per `PrRole`, and `team` — a review asked of a
 * team of yours (`isAskedOfMyTeam`), which is no role of the PR's own.
 */
export type RoleFilter = "all" | PrRole | "team";

/** Everything that narrows or reveals rows. Sort/group are view controls, not filters. */
export interface FilterState {
  role: RoleFilter;
  host: string;
  /**
   * The login whose PRs alone are shown, or null for every author — set by a
   * click on an author on a card, tile or table row. An exact login rather than
   * the search box: a substring would also match titles and repo names. The
   * login alone, not login + host: a person usually carries the same login on
   * every host, and the host pills already narrow to one host when it is not.
   */
  author: string | null;
  search: string;
  attentionOnly: boolean;
  failingOnly: boolean;
  newOnly: boolean;
  mergeableOnly: boolean;
  noReviewsOnly: boolean;
  staleOnly: boolean;
  hideApproved: boolean;
  showDrafts: boolean;
  showIgnored: boolean;
  /**
   * A reveal chip's `only` half: show that category alone, or null for the
   * additive view the two flags above describe. It outranks its own flag —
   * `only` drafts shows drafts whatever `showDrafts` says.
   */
  revealOnly: RevealKey | null;
}

/** The PR fields `prSignal` reads. */
export type SignalPr = Pick<
  PullRequest,
  | "roles"
  | "failingChecks"
  | "pendingChecks"
  | "hasUnaddressedChangeRequest"
  | "hasUnaddressedReviewFeedback"
  | "hasUnaddressedComments"
  | "hasConflicts"
  | "isBehindBase"
  | "unresolvedThreads"
  | "returnedToMe"
  | "myReReviewDue"
  | "awaitingReview"
  | "hasNewActivity"
  | "hasHumanApproval"
  | "reviewDecision"
  | "ciState"
  | "blockedByStack"
  | "requiredReviewPending"
> & Partial<Pick<PullRequest, "waitsForPrs" | "mergeHold">>;

/** The PR fields the filters read — a structural subset, so tests can use light fixtures. */
export type FilterablePr = SignalPr & Pick<
  PullRequest,
  | "isDraft"
  | "isIgnored"
  | "roles"
  | "hostLabel"
  | "needsAttention"
  | "failingChecks"
  | "hasNewActivity"
  | "canBeMerged"
  | "hasNoReviews"
  | "isStale"
  | "viewerApproved"
  | "teamRequests"
  | "title"
  | "repo"
  | "author"
  | "number"
>;

export type SourceKey = "attention" | "failing" | "fresh" | "mergeable" | "noReviews" | "stale";
export type RevealKey = "drafts" | "ignored";

interface SourceChip {
  readonly key: SourceKey;
  /** The `FilterState` flag this chip toggles. */
  readonly flag: "attentionOnly" | "failingOnly" | "newOnly" | "mergeableOnly" | "noReviewsOnly" | "staleOnly";
  readonly matches: (pr: FilterablePr) => boolean;
}

/** The six source chips, in the order they render. Their sets are OR-ed. */
export const SOURCE_CHIPS: readonly SourceChip[] = [
  { key: "attention", flag: "attentionOnly", matches: (pr) => pr.needsAttention },
  { key: "failing", flag: "failingOnly", matches: (pr) => pr.failingChecks.length > 0 },
  { key: "fresh", flag: "newOnly", matches: (pr) => pr.hasNewActivity },
  { key: "mergeable", flag: "mergeableOnly", matches: (pr) => pr.canBeMerged },
  { key: "noReviews", flag: "noReviewsOnly", matches: (pr) => pr.hasNoReviews },
  // Open past the `staleAfterDays` setting (the poller sets the flag).
  { key: "stale", flag: "staleOnly", matches: (pr) => pr.isStale },
];

/**
 * Drops the filters the current settings have made unreachable, so a persisted
 * preference can't survive as a filter whose chip is gone from the row.
 *
 * Today that is `newOnly` under `trackComments: false`: with the setting off no
 * PR ever has `hasNewActivity` (see `applyActivity`), so a stored `newOnly: true`
 * would filter the list down to nothing with nothing on screen to switch off —
 * the one thing a filter must never do. Returns the same object when there is
 * nothing to clear, so a caller can use it as an "is a reset needed" check.
 */
export function sanitizeFilterState(
  state: FilterState,
  { trackComments }: { trackComments: boolean },
): FilterState {
  if (trackComments || !state.newOnly) return state;
  return { ...state, newOnly: false };
}

/** The `FilterState` flag each reveal chip toggles — the reveal counterpart of `SOURCE_CHIPS[].flag`. */
export const REVEAL_FLAG: Record<RevealKey, "showDrafts" | "showIgnored"> = {
  drafts: "showDrafts",
  ignored: "showIgnored",
};

/**
 * A stored `revealOnly` read back: one of the reveal keys, else null — so a
 * view-prefs file from before the `only` half, or a value a later build
 * renamed, loads as the additive view rather than an empty list.
 */
export function parseRevealOnly(value: unknown): RevealKey | null {
  return value === "drafts" || value === "ignored" ? value : null;
}

/** What a click on a reveal chip's `only` half does: switch it on, or off when it is on. */
export function toggleRevealOnly(current: RevealKey | null, key: RevealKey): RevealKey | null {
  return current === key ? null : key;
}

/**
 * The standing workload: PRs that are neither ignored nor drafts. The single
 * definition behind `baselineStats`, the header's `headerCountLabel` and
 * the mascot's mood, so those three can't drift apart.
 */
export function isBaselinePr(pr: Pick<PullRequest, "isDraft" | "isIgnored">): boolean {
  return !pr.isIgnored && !pr.isDraft;
}

/**
 * Whether the PR is on the dashboard ONLY because you already reviewed it: no
 * outstanding request, and not your own PR. Such a PR is *passive* — nobody is
 * waiting on you — which is why it neither claims attention on its own (see
 * `applyActivity` in state.ts) nor repeats a badge the card already carries in a
 * louder form (`PrCard`). One definition rather than two, so the main-process
 * flag and the renderer's badge can't drift apart when a role is added.
 */
export function isPassiveReviewed(pr: Pick<PullRequest, "roles">): boolean {
  return (
    pr.roles.includes("reviewed") &&
    !pr.roles.includes("reviewer") &&
    !pr.roles.includes("author")
  );
}

/**
 * Which pills a Roomy card carries for whose turn it is. The card says that
 * once: the agent's line does while it reads "Your move" (`yourMove`), else one
 * pill. `reviewRequired` is GitHub's plain "Review required", a normal state —
 * but an approval that branch protection still doesn't accept has the same
 * review decision and is a problem, so it always stays.
 */
export function turnPills(
  pr: Pick<PullRequest, "roles" | "returnedToMe" | "requiredReviewPending">,
  yourMove: boolean,
): { role: "reviewer" | "reviewed" | null; backToYou: boolean; reviewRequired: boolean } {
  const quiet = yourMove || pr.returnedToMe;
  const role = quiet ? null : pr.roles.includes("reviewer") ? "reviewer" : isPassiveReviewed(pr) ? "reviewed" : null;
  return {
    role,
    backToYou: pr.returnedToMe && !yourMove,
    reviewRequired: Boolean(pr.requiredReviewPending) || !(quiet || role),
  };
}

/**
 * Whether a PR survives the two reveal chips. Drafts and ignored PRs are hidden
 * by default. An ignored PR — a draft too — is revealed by `Ignored` only: you
 * muted it, and `Drafts` is for your work in progress, not for bringing muted
 * PRs back. A draft you did not ignore is revealed by `Drafts`.
 *
 * With an `only` half on (`revealOnly`) the gate passes that category alone,
 * split by the same rule: `only` ignored is every ignored PR, drafts too;
 * `only` drafts is the drafts you did not ignore.
 */
export function isRevealed(
  pr: Pick<PullRequest, "isDraft" | "isIgnored">,
  {
    showDrafts,
    showIgnored,
    revealOnly,
  }: Pick<FilterState, "showDrafts" | "showIgnored"> & Partial<Pick<FilterState, "revealOnly">>,
): boolean {
  if (revealOnly === "ignored") return pr.isIgnored;
  if (revealOnly === "drafts") return pr.isDraft && !pr.isIgnored;
  if (pr.isIgnored) return showIgnored;
  return !pr.isDraft || showDrafts;
}

/**
 * Whether the PR is asking for your review: GitHub lists you as a requested
 * reviewer (`reviewer`, which a re-request sets again), or your own change
 * request blocks the merge and the author has since acted (`myReReviewDue`) —
 * GitHub never re-requests you on its own there, and nobody else can unblock it.
 *
 * Deliberately narrower than the `myReview` signal: a PR that came back to you
 * (`returnedToMe`) only because someone commented or pushed after your review is
 * not a request. It keeps its violet accent and its "Back to you" badge, but it
 * stays under `Reviewed` until someone asks for you again.
 */
function isAskedOfMe(pr: Pick<PullRequest, "roles" | "myReReviewDue">): boolean {
  return pr.roles.includes("reviewer") || pr.myReReviewDue;
}

/**
 * What the `Hide my approvals` chip takes off the board: a PR whose last word
 * from you was "approved" and which is not asking for you again.
 *
 * The second half is the whole subtlety. A re-request outranks your approval —
 * if someone has asked for your review again, the PR is waiting on you no matter
 * what you said last time, and hiding it would drop live work off the dashboard
 * silently, which is the one thing a filter must never do. "Asking for you
 * again" is `isAskedOfMe`, the same test `To review` uses, so the chip never
 * hides a row from that segment; new comments after your approval do not count.
 * Your approval also un-sets itself (`viewerApproved`) when you supersede it
 * with a change request or branch protection dismisses it on a new push, so
 * nothing here has to track staleness.
 */
export function isFinishedApproval(
  pr: Pick<PullRequest, "viewerApproved" | "roles" | "myReReviewDue">,
): boolean {
  return pr.viewerApproved && !isAskedOfMe(pr);
}

function matchesSearch(pr: FilterablePr, search: string): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  const hay = `${pr.title} ${pr.repo} ${pr.author?.login ?? ""} #${pr.number}`.toLowerCase();
  return hay.includes(q);
}

/**
 * Whether the PR waits for your review: a review is asked of you
 * (`isAskedOfMe`), drafts excluded — what the Board, the agent and the group
 * launches act on. The `To review` segment lists a draft asked of you too, but
 * only behind the `Drafts` chip, like every other segment (`matchesRole`).
 *
 * Not the `myReview` signal, which the routine `review-purple-prs` takes: that
 * one also counts a PR that came back to you through new comments or a push
 * (`returnedToMe`). Such a PR is listed under `Reviewed` until you are asked
 * again — comments from others on a PR you already judged were filling this
 * segment with PRs nobody was waiting on you for.
 */
export function isReviewDue(pr: Pick<PullRequest, "isDraft" | "roles" | "myReReviewDue">): boolean {
  return !pr.isDraft && isAskedOfMe(pr);
}

/**
 * Whether the PR belongs to a role segment. `reviewer` is `isAskedOfMe`, not
 * the role itself — drafts included, so the reveal gate decides about them as
 * in every other segment: the `Drafts` chip shows a draft asked of you here,
 * where `isReviewDue` alone left it under `All` only. `reviewed` is
 * `isPassiveReviewed` minus `isAskedOfMe`:
 * a PR you reviewed and were asked about again waits on you, so it belongs to
 * `To review` alone — `reviewed-by:@me` matches it for its whole open life, and
 * in both segments it read as already done. Your own PR stays out too:
 * `reviewed-by:@me` also matches it once you reply in one of its threads, which
 * GitHub records as a "Commented" review. `author` is plain `roles` membership.
 * One function for the list and for `roleFacetCounts`, so a badge cannot
 * disagree with the rows its segment shows.
 */
function matchesRole(pr: FilterablePr, role: RoleFilter): boolean {
  if (role === "all") return true;
  if (role === "team") return isAskedOfMyTeam(pr);
  if (role === "reviewer") return isAskedOfMe(pr);
  if (role === "reviewed") return isPassiveReviewed(pr) && !isAskedOfMe(pr);
  return pr.roles.includes(role);
}

/**
 * Whether a review of the PR was asked of a team of yours — now, or earlier
 * and answered since by a teammate (`teamRequests` is remembered until the PR
 * closes). Your own PR is left out: a team asked of it is no review of yours.
 * It overlaps the other segments — a PR asked of you and of your team is in
 * `To review` too.
 */
export function isAskedOfMyTeam(pr: Pick<PullRequest, "teamRequests" | "roles">): boolean {
  return (pr.teamRequests?.length ?? 0) > 0 && !pr.roles.includes("author");
}

/**
 * What a click on an author does to the author filter: the filtered author
 * switches it off, any other author replaces it — so the click that narrowed
 * the list is also the one that undoes it.
 */
export function toggleAuthor(current: string | null, login: string): string | null {
  return current === login ? null : login;
}

/** Whether a PR is rendered under the given view state. */
export function isVisible(pr: FilterablePr, state: FilterState): boolean {
  if (!isRevealed(pr, state)) return false;
  if (state.hideApproved && isFinishedApproval(pr)) return false;
  if (!matchesRole(pr, state.role)) return false;
  if (state.host !== "all" && pr.hostLabel !== state.host) return false;
  if (state.author !== null && pr.author?.login !== state.author) return false;
  const sources = SOURCE_CHIPS.filter((chip) => state[chip.flag]);
  if (sources.length > 0 && !sources.some((chip) => chip.matches(pr))) return false;
  return matchesSearch(pr, state.search);
}

export function filterPrs<T extends FilterablePr>(prs: readonly T[], state: FilterState): T[] {
  return prs.filter((pr) => isVisible(pr, state));
}

/** `state` with every source off — the base a source badge is measured against. */
function withoutSources(state: FilterState): FilterState {
  return SOURCE_CHIPS.reduce<FilterState>(
    (acc, chip) => ({ ...acc, [chip.flag]: false }),
    state,
  );
}

/**
 * Badge for a source chip: how many PRs that source holds within the narrowing
 * that is not itself a source — role, host, search and the draft/ignored reveal
 * gate. Deliberately blind to the OTHER sources, because they are OR-ed: a
 * sibling source can only add rows, never take this source's away, so counting
 * the intersection (what this did while the chips were AND-ed) reported 0 and
 * left the chip disabled exactly when the user wanted to combine the two.
 *
 * Not a delta either (unlike `revealDelta`): a source already covered by a
 * sibling would read 0 and disable the chip again, in a new disguise.
 */
export function sourceFacetCount(
  prs: readonly FilterablePr[],
  state: FilterState,
  key: SourceKey,
): number {
  const chip = SOURCE_CHIPS.find((c) => c.key === key);
  if (!chip) return 0;
  return filterPrs(prs, withoutSources(state)).filter(chip.matches).length;
}

/**
 * Badges for the role switch: how many rows each of its five buttons would
 * leave, with every other filter still applied. Without a state, count the
 * baseline workload for each role. A plain count, not a delta like
 * `revealDelta`, because the role buttons are one exclusive choice — a click
 * REPLACES the role rather than adding to it, so "what you'd be left with" is
 * exactly what the button promises.
 *
 * One pass rather than five `filterPrs` calls: `isVisible` gates the role as a
 * plain AND, so a PR is visible under `role: X` exactly when it is visible under
 * `role: "all"` and matches X (`matchesRole`). `To review` and `Reviewed` are
 * disjoint — a PR asked of you is in `To review` only — but neither covers
 * every PR (someone else's PR you never reviewed is in `All` alone), so the
 * role badges need not add up to `All`.
 */
export function roleFacetCounts(
  prs: readonly FilterablePr[],
  state?: FilterState,
): Record<RoleFilter, number> {
  const base = state ? filterPrs(prs, { ...state, role: "all" }) : prs.filter(isBaselinePr);
  const counts: Record<RoleFilter, number> = {
    all: base.length,
    author: 0,
    reviewer: 0,
    reviewed: 0,
    team: 0,
  };
  const roles = (Object.keys(counts) as RoleFilter[]).filter((role) => role !== "all");
  for (const pr of base) {
    for (const role of roles) {
      if (matchesRole(pr, role)) counts[role] += 1;
    }
  }
  return counts;
}

/**
 * Badge for a reveal chip: how many rows the click ADDS (or, when the chip is
 * already on, how many turning it off would take away). Delta rather than
 * category size, so a category already revealed by the other chip reads as 0
 * instead of promising rows that are on screen already.
 */
export function revealDelta(
  prs: readonly FilterablePr[],
  state: FilterState,
  key: RevealKey,
): number {
  const flag = REVEAL_FLAG[key];
  const shown = filterPrs(prs, { ...state, [flag]: true }).length;
  const hidden = filterPrs(prs, { ...state, [flag]: false }).length;
  return shown - hidden;
}

/**
/**
 * Badge for a reveal chip's `only` half: how many rows the list holds with it
 * on — the promise of a click while it is off, the rows on screen while it is
 * on. A plain count, not a delta: like a role button, it replaces what is shown
 * rather than adding to it.
 */
export function revealOnlyCount(
  prs: readonly FilterablePr[],
  state: FilterState,
  key: RevealKey,
): number {
  return filterPrs(prs, { ...state, revealOnly: key }).length;
}

/**
 * Whether a reveal chip renders at all. An OFF chip whose category has no row
 * to add is noise, so it goes; an ON chip always stays — its `only` half on
 * counts as on — or a persisted reveal would become an active filter with no
 * control left to switch it off. The
 * source chips are not asked: they always render, so the row in front of the
 * reveal group never reflows.
 *
 * The category is measured with the SIBLING reveal chip off. The two
 * categories no longer overlap (an ignored draft is `Ignored`'s alone), so
 * the sibling cannot change this number today; measuring without it keeps a
 * click on one chip from ever mounting or unmounting the other if they
 * overlap again. Only an ON chip being switched off over an empty category
 * leaves the row. For the same reason it is measured with no `only` half on:
 * `only` ignored leaves `Drafts` nothing to add, yet the click on `only` must
 * not take the `Drafts` chip away.
 */
export function isRevealChipShown(
  prs: readonly FilterablePr[],
  state: FilterState,
  key: RevealKey,
): boolean {
  if (state[REVEAL_FLAG[key]] || state.revealOnly === key) return true;
  const sibling = REVEAL_FLAG[key === "drafts" ? "ignored" : "drafts"];
  return revealDelta(prs, { ...state, [sibling]: false, revealOnly: null }, key) > 0;
}

/**
 * Tooltip for `Hide my approvals`, saying what its badge counts: the rows it
 * hides (while on) or would hide (while off). The badge itself is dropped at 0,
 * so the title is the only place a 0 is spelled out.
 */
export function hideApprovalsTitle(active: boolean, hidden: number): string {
  const rows = hidden === 1 ? "1 PR you approved that isn't" : `${hidden} PRs you approved that aren't`;
  return `${active ? "Hiding" : "Hide"} ${rows} asking for you again`;
}

/**
 * Badge for the exclude chip: how many rows the click TAKES AWAY (or, while it
 * is on, how many turning it off would bring back). The mirror of `revealDelta`,
 * and a delta for the same reason — a PR already hidden by the sources or
 * the draft gate isn't a row this click can remove, so counting the category
 * itself would promise a change the click doesn't make.
 */
export function excludeDelta(prs: readonly FilterablePr[], state: FilterState): number {
  const kept = filterPrs(prs, { ...state, hideApproved: false }).length;
  const dropped = filterPrs(prs, { ...state, hideApproved: true }).length;
  return kept - dropped;
}

/** Header summary: the standing "is there work for me" picture. */
export interface BaselineStats {
  total: number;
  returned: number;
}

/**
 * The header stats, over the PRs that are neither ignored nor drafts.
 * Deliberately independent of the filters: it answers "how much work is there",
 * not "what's on screen" (`headerCountLabel` covers the latter). Only
 * the two numbers no filter chip shows: the attention / failing / new-comments
 * totals lived here too, and next to the chips' role-scoped counts for the same
 * names they read as a bug.
 */
export function baselineStats(
  prs: readonly (FilterablePr & Pick<PullRequest, "returnedToMe">)[],
): BaselineStats {
  const base = prs.filter(isBaselinePr);
  return {
    total: base.length,
    returned: base.filter((pr) => pr.returnedToMe).length,
  };
}

/**
 * The header's count: `M PRs` while the rendered rows ARE the standing workload,
 * `N of M shown` while they are a strict subset of it. "of" claims containment,
 * so it is only said when it holds: a reveal chip ADDS drafts / ignored PRs on
 * top of the baseline, and "13 of 10 shown" read as a bug. With revealed rows on
 * screen the two numbers are given side by side instead. Equal counts aren't
 * equal sets either — one baseline PR filtered out and one draft revealed in its
 * place tie — which is why the revealed-row check comes first.
 */
export function headerCountLabel(
  rendered: readonly Pick<PullRequest, "isDraft" | "isIgnored">[],
  total: number,
): string {
  if (rendered.some((pr) => !isBaselinePr(pr))) return `${total} PRs · ${rendered.length} shown`;
  return rendered.length === total ? `${total} PRs` : `${rendered.length} of ${total} shown`;
}

/**
 * How many filters currently SHRINK the list — what `Clear filters` resets and
 * badges. Derived from `SOURCE_CHIPS`, so a sixth chip is counted without
 * touching this. `Hide my approvals` counts too: it removes rows, so clearing it
 * means "show me more", the same promise clearing a source makes.
 * `Drafts`/`Ignored` are left out on purpose — they REVEAL rows, so clearing
 * them would shrink the list and break that promise. Their `only` half is
 * counted: it hides every other PR, so clearing it shows more.
 * The role switch is left out too: it picks whose PRs you are looking at, a
 * scope the user set on purpose, so `Clear filters` keeps it.
 */
export function activeFilterCount(state: FilterState): number {
  let n = 0;
  if (state.search.trim()) n += 1;
  if (state.host !== "all") n += 1;
  if (state.author !== null) n += 1;
  if (state.hideApproved) n += 1;
  if (state.revealOnly) n += 1;
  for (const chip of SOURCE_CHIPS) {
    if (state[chip.flag]) n += 1;
  }
  return n;
}

/**
 * Which "nothing to show" story the empty state tells:
 *
 * - `no-prs` — the fetch itself came back empty;
 * - `all-hidden` — no filter is narrowing anything, so every PR is a draft
 *   and/or ignored and only the reveal chips can surface them;
 * - `no-match` — a filter really is at work.
 *
 * Only meaningful while the rendered list is empty — the caller checks that
 * before asking. Keeping the discriminant here (rather than inline in the
 * renderer) is what lets the copy's claims be unit-tested.
 */
export type EmptyStateKind = "no-prs" | "all-hidden" | "no-match";

export function emptyStateKind(state: FilterState, totalCount: number): EmptyStateKind {
  if (totalCount === 0) return "no-prs";
  // Role is not counted by `activeFilterCount`, but it still narrows the list.
  return activeFilterCount(state) === 0 && state.role === "all" ? "all-hidden" : "no-match";
}

/** A way out of an empty list: the button's action. */
export type EmptyStateAction = "clearFilters" | "allRoles" | "clearAll" | "showDrafts" | "showIgnored";

/** The state with every filter `activeFilterCount` counts taken off. */
function withoutFilters(state: FilterState): FilterState {
  const cleared: FilterState = { ...state, search: "", host: "all", author: null, hideApproved: false, revealOnly: null };
  for (const chip of SOURCE_CHIPS) cleared[chip.flag] = false;
  return cleared;
}

/**
 * The buttons an empty list offers — only those that bring rows back: clearing
 * the filters, the role (`Clear filters` keeps it), or both at once when
 * neither is enough; and the reveal chips once only they hide the rest.
 */
export function emptyStateActions(prs: readonly FilterablePr[], state: FilterState): EmptyStateAction[] {
  const shows = (s: FilterState) => filterPrs(prs, s).length > 0;
  const cleared = withoutFilters(state);
  const single: EmptyStateAction[] = [];
  if (shows(cleared)) single.push("clearFilters");
  if (shows({ ...state, role: "all" })) single.push("allRoles");
  if (single.length > 0) return single;
  const open: FilterState = { ...cleared, role: "all" };
  if (shows(open)) return ["clearAll"];
  // Here the reveal gate alone hides the rows; a filter still on would hide them after it too.
  if (activeFilterCount(state) > 0 || state.role !== "all") return [];
  const reveal: EmptyStateAction[] = [];
  if (!state.showDrafts && shows({ ...open, showDrafts: true })) reveal.push("showDrafts");
  if (!state.showIgnored && shows({ ...open, showIgnored: true })) reveal.push("showIgnored");
  return reveal;
}

/**
 * How many of the hidden PRs still want you — what the `all-hidden` empty state
 * may not stay silent about, since `baselineStats` no longer counts them and
 * notifications still fire for them.
 *
 * Ignored PRs are excluded even when `needsAttention` is true (nothing clears it
 * for them — see `applyActivity`): the user muted those on purpose, so claiming
 * they need attention would be the same false statement in the other direction.
 * In the `all-hidden` case every PR is a draft and/or ignored, so what remains is
 * exactly "drafts that need you".
 */
export function hiddenAttentionCount(
  prs: readonly Pick<PullRequest, "isIgnored" | "needsAttention">[],
): number {
  return prs.filter((pr) => !pr.isIgnored && pr.needsAttention).length;
}

/**
 * Card signal, in priority order — drives the left accent.
 *
 * Lives here rather than in `PrCard` so it can be unit-tested: it is a pure
 * function of a PullRequest, and this is the renderer-importable, Node-free half
 * of `shared`. Only the decision moved; the colour mapping (`ACCENT`) stays in
 * the component. Two of its branches read `hasNewActivity`, which is what makes
 * the accent change under `trackComments: false` a testable promise rather than
 * a hand-checked one.
 */
export type PrSignal = "blocked" | "myReview" | "waiting" | "attention" | "approved" | "idle";

/**
 * Classify a PR by signal priority.
 *  - blocked (red): your PR is blocked and needs your action — failing CI, a
 *    change request you haven't re-requested review on, a reviewer comment
 *    you haven't answered (an unresolved thread whose last comment isn't yours,
 *    even from a plain "Comment" review with green CI), a merge conflict you
 *    must resolve (`hasConflicts`) — the latter blocks merge even when CI is
 *    green and the PR is approved, so it belongs here, not in `approved` — or
 *    ANY open review thread at all (`unresolvedThreads > 0`, ungated by
 *    `trackComments`, unlike `hasUnaddressedComments` above). The two thread
 *    checks look redundant but aren't: `hasUnaddressedComments` requires the
 *    thread's last comment to be from someone other than you, which reads as
 *    "answered" the moment a reviewing agent posts under YOUR OWN account
 *    (the automated review routines authenticate as the PR author) — the
 *    thread is then open forever with your own name on the last comment and
 *    never trips that check. An open thread is unfinished work regardless of
 *    whose login is on it, so this term ignores the last-comment-author
 *    question entirely and reacts to `isResolved` alone. Only for PRs you
 *    authored.
 *  - myReview (violet): a review is being requested of you and you haven't
 *    submitted one yet — your turn to act. The `reviewer` role comes from
 *    GitHub's `review-requested:@me`, so it clears itself once you review.
 *    Also covers a PR that came back to you (`returnedToMe`) after you reviewed
 *    or opened it — GitHub drops the reviewer role once you review, so this is
 *    what keeps a re-review on your radar. Ranked right after your own blocked
 *    PRs so review requests never blend into the rest.
 *  - waiting (gray): your PR is awaiting someone else's review and nobody has
 *    approved yet (ball in their court) — nothing required from you. Any open
 *    thread on your own PR is caught by `blocked` above before reaching this
 *    branch, so by the time a PR gets here it genuinely has none.
 *  - waiting also covers your PR that is approved yet still `requiredReviewPending`
 *    (branch protection wants another reviewer, typically a code owner).
 *  - approved (green): at least one human approval, CI isn't failing or
 *    running, and there are no open threads. A single human approve is enough —
 *    even if other reviewers are still pending, and even if the PR has no checks
 *    at all. We key off an actual approval rather than requiring
 *    `reviewDecision === "APPROVED"`, which stays null/REVIEW_REQUIRED on repos
 *    without required-review rules — but we still consult `reviewDecision` as a
 *    disqualifier: a live `CHANGES_REQUESTED` (e.g. a second reviewer whose
 *    change request gates the merge even after being re-requested) keeps the PR
 *    out of green, since it isn't actually mergeable. Ranked
 *    ABOVE attention: an approved, green PR stays green even when it has unread
 *    comments, so opening it (which clears `hasNewActivity`) doesn't flip the
 *    accent from amber to green. Open threads and running CI still demote it,
 *    since those are unfinished work. In practice this branch only reaches a
 *    non-author PR you're reviewing: an approved PR you authored with open
 *    threads was already caught by `blocked`.
 *  - attention (amber): new comments, open threads, CI running — and an
 *    otherwise green PR that waits for a lower PR of its stack (`blockedByStack`)
 *    or for a PR its description says to merge first (`waitsForPrs`),
 *    or one whose description says not to merge it yet (`mergeHold`).
 *
 * `trackComments` mirrors the same flag in `state.ts`'s `needsAttention`: off,
 * `hasUnaddressedComments` and `unresolvedThreads` stop feeding the accent too,
 * or a card excluded from "Need attention" by the setting would still paint
 * itself red/amber for the exact signal the setting just muted. The one
 * exception is `blocked`'s own-PR `unresolvedThreads > 0` term above: it exists
 * specifically to survive the login-collision case where `trackComments`-gated
 * signals go quiet by design, so gating it the same way would defeat its
 * purpose.
 */
export function prSignal(pr: SignalPr, { trackComments }: { trackComments: boolean }): PrSignal {
  const isAuthor = pr.roles.includes("author");

  if (
    isAuthor &&
    (pr.failingChecks.length > 0 ||
      pr.hasUnaddressedChangeRequest ||
      // Approval body feedback requires reviewer clearance, regardless of tracking.
      pr.hasUnaddressedReviewFeedback ||
      (trackComments && pr.hasUnaddressedComments) ||
      pr.hasConflicts ||
      pr.isBehindBase ||
      pr.unresolvedThreads > 0)
  ) {
    return "blocked";
  }
  // `myReReviewDue` belongs with these two: it is the same "your move" state,
  // just reached by your own standing change request rather than by a request
  // or new activity. Kept in step with `needsAttention` in state.ts, which this
  // function mirrors — moving one without the other lets the count and the
  // accent disagree.
  if (pr.roles.includes("reviewer") || pr.returnedToMe || pr.myReReviewDue) {
    return "myReview";
  }
  // An approval that does not satisfy branch protection (a code owner's is still
  // missing) leaves the ball with the reviewers just as no approval does.
  if (
    isAuthor &&
    !pr.hasNewActivity &&
    ((pr.awaitingReview && !pr.hasHumanApproval) || pr.requiredReviewPending)
  ) {
    return "waiting";
  }
  if (
    pr.hasHumanApproval &&
    !pr.requiredReviewPending &&
    pr.reviewDecision !== "CHANGES_REQUESTED" &&
    pr.ciState !== "failure" &&
    pr.ciState !== "pending" &&
    (!trackComments || pr.unresolvedThreads === 0)
  ) {
    // Green means "can merge now". A PR above the bottom of a native stack
    // cannot — GitHub merges stacks bottom-up — so it waits in amber instead.
    // The same for a merge order its description sets ("Merge after #4620").
    return pr.blockedByStack || (pr.waitsForPrs?.length ?? 0) > 0 || pr.mergeHold != null ? "attention" : "approved";
  }
  if (pr.hasNewActivity || (trackComments && pr.unresolvedThreads > 0) || pr.pendingChecks.length > 0) {
    return "attention";
  }
  return "idle";
}
