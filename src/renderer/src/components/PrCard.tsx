import { useContext } from "react";
import { DraftWatermark } from "./DraftWatermark";

import { jiraBrowseUrl, stripLeadingIssueKey } from "../../../shared/issue-key";
import { prSignal, turnPills, type PrSignal } from "../../../shared/pr-filter";
import { basePrTitle, hiddenParentOf } from "../../../shared/pr-group";
import { repoShortName } from "../../../shared/pr-table";
import type { PullRequest, ReviewDecision, Reviewer } from "../../../shared/types";
import { cn, relativeTime } from "../format";
import { navProps } from "../pr-nav";
import { AuthorButton } from "./AuthorButton";
import { BasePrContext } from "./base-pr-context";
import { BasePrMarker } from "./BasePrMarker";
import { CheckBadge, CheckGroupBadge } from "./CheckBadge";
import { collapseChecks } from "../../../shared/check-groups";
import { ClaudeButton, ClaudeGlow } from "./ClaudeButton";
import { ReviewReadinessButton } from "./ReviewReadiness";
import { StackBadge } from "./StackBadge";
import { MergeHoldBadge } from "./MergeHoldBadge";
import { WaitsForBadge } from "./WaitsForBadge";
import { AgentStatusLine, useAgentWord } from "./AgentStatus";
import { StaleCloseButton } from "./StaleCloseDialog";
import { CopyLinkButton, IgnoreButton, JiraKeyPill } from "./card-controls";

interface Props {
  pr: PullRequest;
  onOpen: (pr: PullRequest) => void;
  onMarkSeen: (pr: PullRequest) => void;
  /** Ignore (hide) the PR, or un-ignore it when already ignored. */
  onToggleIgnore: (pr: PullRequest) => void;
  /** Hide the host/repo line (redundant inside a per-repo group). */
  hideRepo?: boolean;
  /** Name the host: only when the list mixes several, else it is the same word on every card. */
  showHost?: boolean;
  /** Mirrors the `trackComments` setting — see `prSignal`. */
  trackComments: boolean;
  /**
   * The configured Jira site, or null when Jira isn't set up — the issue-key
   * link is rendered only when a real URL can be built, so a user without Jira
   * sees no dead badge.
   */
  jiraBaseUrl?: string | null;
  /**
   * The "group by parent task" cluster the card sits in, or null outside one —
   * what decides whether the task between the PR and the heading is named.
   */
  parentGroupKey?: string | null;
  /** Inside a task block, whose heading already carries the issue key and the task above it. */
  hideIssueKey?: boolean;
}

const ACCENT: Record<PrSignal, string> = {
  blocked: "border-l-red-500",
  myReview: "border-l-violet-500",
  waiting: "border-l-line-strong",
  attention: "border-l-amber-500",
  approved: "border-l-emerald-500",
  idle: "border-l-line-strong",
};

function accentClass(pr: PullRequest, trackComments: boolean): string {
  return ACCENT[prSignal(pr, { trackComments })];
}

function reviewLabel(decision: ReviewDecision): { text: string; cls: string } | null {
  switch (decision) {
    case "APPROVED":
      return {
        text: "Approved",
        cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40",
      };
    case "CHANGES_REQUESTED":
      return {
        text: "Changes requested",
        cls: "bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/40",
      };
    case "REVIEW_REQUIRED":
      return { text: "Review required", cls: "bg-elevated text-fg-muted border-line-strong" };
    default:
      return null;
  }
}

const pill = "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium";

/** Whole days since an ISO timestamp. */
function daysSince(iso: string): number {
  return Math.floor((Date.now() - new Date(iso).getTime()) / 864e5);
}

const REVIEWER_RING: Record<Reviewer["reviewState"], string> = {
  approved: "ring-emerald-500",
  changes_requested: "ring-red-500",
  pending: "ring-amber-500",
  dismissed: "ring-line-strong",
  commented: "ring-line-strong",
};

const REVIEWER_LABEL: Record<Reviewer["reviewState"], string> = {
  approved: "approved",
  changes_requested: "changes requested",
  pending: "pending",
  dismissed: "review dismissed",
  commented: "commented",
};

function ReviewerBadge({ r }: { r: Reviewer }) {
  const label = REVIEWER_LABEL[r.reviewState];
  return r.avatarUrl ? (
    <img
      src={r.avatarUrl}
      alt=""
      width={18}
      height={18}
      title={`${r.login}: ${label}`}
      className={cn("rounded-full ring-2", REVIEWER_RING[r.reviewState])}
    />
  ) : (
    <span
      title={`${r.login}: ${label}`}
      className={cn(
        "inline-flex h-[18px] w-[18px] items-center justify-center rounded-full ring-2 bg-elevated text-[9px] text-fg-muted uppercase",
        REVIEWER_RING[r.reviewState],
      )}
    >
      {r.login[0]}
    </span>
  );
}

/** Green umbrella — marks a stacked PR (base is not the repo's default branch). */
function UmbrellaIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M22 12a10 10 0 0 0-20 0Z" />
      <path d="M12 12v8a2 2 0 0 0 4 0" />
      <path d="M12 2v1" />
    </svg>
  );
}

export function PrCard({
  pr,
  onOpen,
  onMarkSeen,
  onToggleIgnore,
  hideRepo = false,
  showHost = false,
  jiraBaseUrl = null,
  parentGroupKey = null,
  hideIssueKey = false,
  trackComments,
}: Props) {
  const basePr = useContext(BasePrContext).get(pr.id);
  const review = reviewLabel(pr.reviewDecision);
  // Under an epic heading a subtask's PR would say nothing of the task it
  // belongs to; this line names it, linked to Jira when a site is set.
  const task = hideIssueKey ? null : hiddenParentOf(pr, parentGroupKey);
  const taskUrl = task ? jiraBrowseUrl(jiraBaseUrl, task.key) : null;
  const taskLabel = task ? (task.summary ? `${task.key} · ${task.summary}` : task.key) : "";
  // Null unless both a site and a parsed key exist — the badge is the link, so
  // there is nothing to show without one.
  const jiraUrl = jiraBrowseUrl(jiraBaseUrl, pr.issueKey);
  // Most titles open with the key ("ENG-1: Fix the thing"), so once the badge
  // carries it the prefix is said twice. Dropped only when the badge is actually
  // there — without it the title is the sole place the key appears.
  const displayTitle = jiraUrl || hideIssueKey ? stripLeadingIssueKey(pr.title, pr.issueKey) : pr.title;
  const passed = pr.checks.filter((c) => c.state === "success");
  // The card says once that it is your move: the agent's line when it does,
  // else one pill. A normal state gets no pill of its own beside either.
  const word = useAgentWord(pr);
  const turn = turnPills(pr, word?.stage.column === "you");
  const ageDays = daysSince(pr.createdAt);
  const times = `Opened ${relativeTime(pr.createdAt)} · updated ${relativeTime(pr.updatedAt)} (${new Date(pr.updatedAt).toLocaleString()})`;

  return (
    <div
      data-pr-id={pr.id}
      {...navProps(pr)}
      className={cn(
        // Hover darkens every side but the left: that one is the accent stripe,
        // and a plain `hover:border-*` colour repaints it grey.
        "group/card relative isolate flex flex-col overflow-hidden rounded-lg border border-line border-l-4 bg-surface p-4 shadow-tile transition-colors hover:border-y-line-strong hover:border-r-line-strong",
        accentClass(pr, trackComments),
        // Revealed by the Ignored chip: on screen, but not part of the workload
        // the header counts — so it reads as set aside rather than as normal.
        pr.isIgnored && "opacity-60 hover:opacity-100",
      )}
    >
      <ClaudeGlow pr={pr} />
      <DraftWatermark pr={pr} size="card" />
      {/* Top row: repo/number, Jira key, the Claude button */}
      <div className="mb-1 flex items-center justify-between gap-2 text-xs text-fg-subtle">
        <div className="flex min-w-0 items-center gap-2">
          {hideRepo ? (
            <span className="shrink-0 text-sm font-semibold tabular-nums text-fg-secondary">#{pr.number}</span>
          ) : (
            <>
              {showHost && <span className="rounded bg-elevated px-1.5 py-0.5 text-fg-muted">{pr.hostLabel}</span>}
              {/* The number is the PR's identity — it must survive a long repo
                  name, so only the repo part truncates and #number stays put. */}
              <span className="flex min-w-0 items-center gap-1" title={`${pr.repo} #${pr.number}`}>
                <span className="truncate">{repoShortName(pr.repo)}</span>
                <span className="shrink-0 text-sm font-semibold tabular-nums text-fg-secondary">#{pr.number}</span>
              </span>
            </>
          )}
          {pr.isDraft && (
            <span className="rounded bg-elevated px-1.5 py-0.5 text-fg-muted">Draft</span>
          )}
          {/* An ignored draft carries both badges: it is a draft, and the
              Ignored chip is the one that reveals it. */}
          {pr.isIgnored && (
            <span className="rounded bg-elevated px-1.5 py-0.5 text-fg-muted">Ignored</span>
          )}
          {/* A native stack says more than the base branch does — its badge
              replaces the umbrella, which stays for hand-made stacks. */}
          <StackBadge pr={pr} />
          {!pr.stack && !pr.baseIsDefaultBranch && (
            basePr ? (
              // A hand-made stack: name the PR under this one, which merges first.
              <BasePrMarker
                pr={pr}
                base={basePr}
                trackComments={trackComments}
                onOpen={onOpen}
                className="inline-flex shrink-0 items-center gap-0.5 rounded px-0.5 text-emerald-600 tabular-nums hover:bg-elevated dark:text-emerald-400"
              >
                <UmbrellaIcon />
                <span>on #{basePr.number}</span>
              </BasePrMarker>
            ) : (
              <span
                title={basePrTitle(pr, undefined)}
                aria-label={`Based on branch ${pr.baseRefName}`}
                className="shrink-0 text-emerald-600 dark:text-emerald-400"
              >
                <UmbrellaIcon />
              </span>
            )
          )}
          {/* Shown on hover, on keyboard focus and while the readiness dialog is
              open; they keep their room, so nothing on the line moves. */}
          <span className="inline-flex shrink-0 items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover/card:opacity-100 group-focus-visible/card:opacity-100 has-[[aria-expanded=true]]:opacity-100">
            <CopyLinkButton url={pr.url} noun="PR" size="card" />
            <IgnoreButton pr={pr} noun="PR" size="card" onToggleIgnore={onToggleIgnore} />
            <ReviewReadinessButton pr={pr} compact />
          </span>
          {/* The issue key, straight to Jira, on the top line with the PR's own
              number: both say which work this is. It opens in the system browser
              rather than navigating this window. */}
          {!hideIssueKey && jiraUrl && pr.issueKey && <JiraKeyPill issueKey={pr.issueKey} url={jiraUrl} />}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ClaudeButton pr={pr} trackComments={trackComments} />
        </div>
      </div>

      {task &&
        (taskUrl ? (
          <button
            type="button"
            onClick={() => window.api.openExternal(taskUrl).catch(() => {})}
            title={`Part of ${taskLabel} — open in Jira`}
            className="mb-0.5 block max-w-full truncate text-left text-xs text-fg-subtle hover:text-sky-600 hover:underline dark:hover:text-sky-300"
          >
            ↳ {taskLabel}
          </button>
        ) : (
          <div title={`Part of ${taskLabel}`} className="mb-0.5 truncate text-xs text-fg-subtle">
            ↳ {taskLabel}
          </div>
        ))}

      {/* Title — clicking opens the PR and marks it as seen. Only as wide as
          its text: the empty space to its right is no link, so a stray click
          there opens nothing. */}
      <button
        type="button"
        onClick={() => onOpen(pr)}
        // One line, cut with "…": the full title is always on hover.
        title={pr.title}
        className="mb-2 block w-fit max-w-full truncate text-left text-[15px] font-semibold leading-snug text-fg hover:text-sky-600 hover:underline dark:hover:text-sky-300"
      >
        {displayTitle}
      </button>

      {/* Meta: author and age, then only what is a problem or news; the reviewers at the end */}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        {pr.author && (
          <AuthorButton
            login={pr.author.login}
            className="inline-flex items-center gap-1.5 text-xs text-fg-muted"
          >
            <img
              src={pr.author.avatarUrl}
              alt=""
              width={18}
              height={18}
              className="rounded-full"
            />
            {pr.author.login}
          </AuthorButton>
        )}

        {/* A stale PR says its age in its own, louder pill — one age is enough. */}
        {!pr.isStale && (
          <span title={times} className="text-xs text-fg-subtle">
            {relativeTime(pr.createdAt)}
          </span>
        )}

        {pr.roles.includes("author") && (
          <span className={cn(pill, "border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300")}>
            Author
          </span>
        )}
        {turn.role === "reviewer" && (
          <span
            className={cn(
              pill,
              "border-violet-500/40 bg-violet-500/15 text-violet-700 dark:text-violet-300",
            )}
          >
            Reviewer
          </span>
        )}
        {/* Shown only when nothing louder is on the card — an outstanding
            request ("Reviewer") or your own PR ("Author") already says why it's
            here. Same predicate the attention flag uses, so badge and accent
            always agree. */}
        {turn.role === "reviewed" && (
          <span
            title="You already reviewed this PR — GitHub cleared the review request, so it stays here to keep it on your radar, not because someone is waiting on you"
            className={cn(pill, "border-slate-500/40 bg-slate-500/15 text-fg-muted")}
          >
            Reviewed
          </span>
        )}

        {pr.roles.includes("author") && pr.hasConflicts && (
          <span
            title="GitHub reports a merge conflict with the base branch — resolve it before this can merge"
            className={cn(pill, "border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300")}
          >
            ⚠ Merge conflict
          </span>
        )}

        {pr.roles.includes("author") && pr.hasUnaddressedReviewFeedback && (
          <span title="Approval includes feedback: process it, then acknowledge this review with 👀 as PR author" className={cn(pill, "border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300")}>
            💬 Review feedback
          </span>
        )}

        {pr.roles.includes("author") && pr.isBehindBase && (
          <span
            title="GitHub requires this branch to be updated with the base branch before merging"
            className={cn(pill, "border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300")}
          >
            ⚠ Update base
          </span>
        )}

        {review && (pr.reviewDecision !== "REVIEW_REQUIRED" || turn.reviewRequired) &&
          (pr.requiredReviewPending ? (
            <span
              className={cn(pill, "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40")}
              title="Approved, but branch protection still requires another review (e.g. a code owner) before it can merge"
            >
              Required review pending
            </span>
          ) : (
            <span className={cn(pill, review.cls)}>{review.text}</span>
          ))}

        <MergeHoldBadge pr={pr} variant="pill" />

        <WaitsForBadge pr={pr} variant="pill" />

        {turn.backToYou && (
          <span
            title="New changes since you last looked — back in your court to re-review"
            className={cn(
              pill,
              "border-violet-500/40 bg-violet-500/15 text-violet-700 dark:text-violet-300",
            )}
          >
            ↩ Back to you
          </span>
        )}

        {pr.isStale && (
          <span
            title={`Open for ${ageDays} days — past the stale threshold\n${times}`}
            className={cn(pill, "border-stone-500/40 bg-stone-500/15 text-stone-700 dark:text-stone-300")}
          >
            🕸 Stale · {ageDays}d
          </span>
        )}
        <StaleCloseButton pr={pr} />

        {pr.unresolvedThreads > 0 && (
          <span
            className={cn(
              pill,
              "border-orange-500/40 bg-orange-500/15 text-orange-700 dark:text-orange-300",
            )}
          >
            💬 {pr.unresolvedThreads} to resolve
          </span>
        )}

        {pr.hasNewActivity && (
          <span className="inline-flex items-center gap-1">
            <span
              className={cn(
                pill,
                "border-amber-400/50 bg-amber-400/20 text-amber-700 dark:text-amber-200",
              )}
            >
              ✦ New comments
            </span>
            <button
              type="button"
              onClick={() => onMarkSeen(pr)}
              title="Mark as seen"
              className="rounded-md border border-line-strong px-1.5 py-0.5 text-xs text-fg-muted hover:bg-elevated hover:text-fg"
            >
              ✓
            </button>
          </span>
        )}
        {/* CI: failures first, then pending, by name. All green is one quiet
            word whose tooltip names the checks. No checks at all, no tag. */}
        {pr.checks.length > 0 && (
          <>
            {/* Several checks in one state are one badge (shared/check-groups.ts). */}
            {collapseChecks([...pr.failingChecks, ...pr.pendingChecks]).map((item) =>
              item.kind === "one" ? (
                <CheckBadge key={`c-${item.check.state}-${item.check.name}`} check={item.check} />
              ) : (
                <CheckGroupBadge key={`g-${item.state}`} item={item} url={`${pr.url}/checks`} />
              ),
            )}

            {pr.failingChecks.length === 0 &&
              pr.pendingChecks.length === 0 &&
              (pr.ciState === "success" && passed.length > 0 ? (
                <a
                  href={`${pr.url}/checks`}
                  target="_blank"
                  rel="noreferrer"
                  title={passed.map((c) => c.name).join("\n")}
                  className="text-xs text-emerald-700 hover:underline dark:text-emerald-300"
                >
                  ✓ CI
                </a>
              ) : (
                <span className="text-xs text-fg-subtle">CI: no failures</span>
              ))}
          </>
        )}
        {/* The avatar rings say who has not reviewed yet, so no "Waiting for" pill repeats it. */}
        {pr.reviewers.length > 0 && (
          <div role="group" aria-label="Reviewers" className="ml-auto flex flex-wrap items-center gap-1.5">
            {pr.reviewers.map((r) => (
              <ReviewerBadge key={r.login} r={r} />
            ))}
          </div>
        )}
      </div>

      {/* What the PR agent is doing with it — the card's last row, where the eye ends; nothing while it has nothing here. */}
      <AgentStatusLine word={word} />
    </div>
  );
}
