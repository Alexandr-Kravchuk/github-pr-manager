import { brokenLayerBelow, STACK_REBASE_HINT } from "./agent-stack";
import { localClock, MERGE_HOLDS, OWN_SESSION_WHY, reviewersToAskAgain, SETTLING_WHY } from "./agent-view";
import type { AgentRunKind, AgentScenario, AgentSettings, PullRequest } from "./types";

export type { AgentScenario };

// Which PRs the agent should work on, and how. Decided from the PR's current
// state rather than from a transition between two snapshots: a transition seen
// while the app was closed would be lost, while a state is still there on the
// next tick. The ledger key (`jobKey`) is what keeps one state from being
// worked twice. Node-free so the Board can say why a PR is idle with the very
// same rules.

export interface AgentJob {
  /** Ledger key: the same key is never run twice. */
  key: string;
  prId: string;
  prNumber: number;
  repo: string;
  url: string;
  scenario: AgentScenario;
  kind: AgentRunKind;
  /** Shadow prepares and waits for you; on posts. A brief never posts, whatever the mode. */
  mode: "shadow" | "on";
  /** When the PR was opened — the queue runs oldest first. */
  createdAt: string;
  /** Drive: what it is driven for — "ci", "conflicts", "comments". */
  reasons?: string[];
  /**
   * Re-review: over your threads only — the head had its full review already
   * (`reviewedHead`), so the author's answer on it, or a new request, is
   * checked without the review skill's reviewers.
   */
  threadsOnly?: true;
}

/**
 * Why a run on your PR: CI, a conflict, reviewers' comments — or "self", a
 * self-review before reviewers see it. "feedback", the points in an approval's
 * text, only on your say-so (`askedDriveReasons`): an approval asks nothing the
 * plan should start a run for by itself.
 */
export type DriveReason = "ci" | "conflicts" | "comments" | "feedback" | "self";

export interface PlanContext {
  /** A Claude session of yours is on this PR — the agent stays out of its way. */
  hasOwnSession: (pr: PullRequest) => boolean;
  /**
   * Drive: why a PR is out of attempts, or null. The core keeps the count
   * (an attempt is a run that ended in a push) and resets it when CI goes
   * green or someone else pushes.
   */
  driveExhausted?: (pr: PullRequest) => string | null;
  /** This head of your PR had its self-review already — or is the agent's own push, which needs none. */
  selfReviewed?: (pr: PullRequest) => boolean;
  /**
   * Your PR is driven by an SDLC orchestrator run — why the agent leaves it
   * alone, or null. The run reviews it, fixes the findings, answers the
   * reviewers and watches CI itself.
   */
  orchestrated?: (pr: PullRequest) => string | null;
  /**
   * Re-approve / re-ask, for this head (`agent-reapprove.ts`): "unchecked" —
   * main hasn't read the PR's dismissals yet; "checking"; "same" — only the
   * base changed, an offer is (or was) made; "pass" — nothing to give again,
   * the other rules decide. Absent: "pass".
   */
  reapproveState?: (pr: PullRequest, scenario: "reapprove" | "reask") => "unchecked" | "checking" | "same" | "pass";
  /**
   * A PR you reviewed that got a push and nothing else since: whether its new
   * head is the change you reviewed on a new base — a stack GitHub rebased
   * after a lower layer merged, the base merged in. "unchecked" — main hasn't
   * looked yet; "checking"; "same" — no re-review needed; "changed" — the
   * re-review runs. Absent: "changed".
   */
  baseOnlyState?: (pr: PullRequest) => "unchecked" | "checking" | "same" | "changed";
  /**
   * Why no session can work on this PR's code — no clone of its repository —
   * or null. A run needs one; without it the PR waits with this reason
   * instead of being queued only to fail, and to notify, on every new trigger.
   */
  noCheckout?: (pr: PullRequest) => string | null;
  /** The clock a PR's settling is measured against (`settlesUntil`). Absent: the real one. */
  now?: Date;
  /**
   * The ledger has this job already — it ran, failed or was dismissed: the
   * plan hands it on unsettled, so the PR's reason says how it went rather
   * than that the agent waits to start it. Absent: none is known.
   */
  known?: (key: string) => boolean;
  /**
   * The latest review of this PR the agent published — any event, a plain
   * "Comment" too — or null. It counts as your review where GitHub has none
   * of yours (`withAgentReview`). Absent: never.
   */
  agentReviewed?: (pr: PullRequest) => AgentReview | null;
  /**
   * A full review or re-review of this head already went over it — the
   * agent's own or one you asked for, by the agent's ledger. What the author
   * does next on the same head (a thread answer, a new request) then gets a
   * re-review of your threads only (`threadsOnly`): one full re-review per
   * head, not one per answer. Absent: never — every re-review is full.
   */
  reviewedHead?: (pr: PullRequest) => boolean;
}

/** A review the agent published: when it went out, and the head it was of. */
export interface AgentReview {
  at: string;
  head: string;
}

/**
 * The PR as the re-review rules read it. GitHub's "you reviewed it"
 * (`viewerHasReviewed`) counts an approval or a change request only, so after
 * a review the agent published as a plain "Comment" every new head looked
 * like a first review again — a brief and a whole review on each push (#295:
 * six of each). Then the agent's review stands in for yours: its time and head
 * become `viewerReviewedAt` / `viewerReviewedOid`, and a new head gets a
 * re-review of what changed since. Your own review on GitHub wins whenever
 * there is one. Only the plan reads this — the filters, the roles and the
 * Board keep GitHub's answer. A Comment review of your own is not counted: one
 * per reviewer is all `latestReviews` returns, a reply in someone's thread is
 * such a review too, and a plain question would turn the whole review into a
 * look at the latest changes only.
 */
export function withAgentReview(pr: PullRequest, review: AgentReview | null): PullRequest {
  if (pr.viewerHasReviewed || !review) return pr;
  return {
    ...pr,
    viewerHasReviewed: true,
    viewerReviewedAt: review.at,
    viewerReviewedHead: pr.headOid !== null && pr.headOid === review.head,
    viewerReviewedOid: review.head,
  };
}

export { SETTLING_WHY };

/**
 * Until when a review, brief or re-review the agent would plan itself waits
 * for the PR to settle, or null when it has: authors — and their own agents —
 * push every 10–30 minutes, and a run on a head replaced while it ran is a
 * whole run for nothing. Settled is `settleMinutes` with no push, no answer of
 * the author's in a thread and no review asked for. A time further ahead than
 * the wait itself (a committer's clock gone wrong — the push time falls back
 * to the commit's date) says nothing, or it would hold the PR for as long.
 */
export function settlesUntil(
  pr: Pick<PullRequest, "lastCommitPushedAt" | "authorRepliedAt" | "reviewRequestedAt">,
  s: AgentSettings,
  now: Date,
): Date | null {
  const wait = s.limits.settleMinutes * 60_000;
  if (!(wait > 0)) return null;
  const t = now.getTime();
  let latest = -Infinity;
  for (const at of [pr.lastCommitPushedAt, pr.authorRepliedAt, pr.reviewRequestedAt]) {
    const v = at ? Date.parse(at) : NaN;
    if (Number.isFinite(v) && v <= t + wait && v > latest) latest = v;
  }
  return latest + wait > t ? new Date(latest + wait) : null;
}

/** Why your PR gets no self-review now, or null when it should get one. */
function selfReviewBlock(pr: PullRequest, s: AgentSettings, ctx: PlanContext): string | null {
  if (s.scenarios.selfReview.mode === "off") return "self-reviews are off";
  if (pr.isDraft) return "a draft — self-reviewed once it is ready for review";
  if (pr.isCrossRepository) return "from a fork — the agent pushes only to branches of the repository itself";
  if (ctx.hasOwnSession(pr)) return OWN_SESSION_WHY.charAt(0).toLowerCase() + OWN_SESSION_WHY.slice(1);
  if (ctx.selfReviewed?.(pr)) return "self-reviewed at this head";
  return null;
}

export interface PlanResult {
  jobs: AgentJob[];
  /** Your PRs ready to merge: an offer with a button, never a run. */
  merges: AgentJob[];
  /**
   * Approvals a base-only push may have dismissed — never a run either: those
   * main still has to check, and those it found the same (their offers stand).
   */
  reapprovals: AgentJob[];
  /**
   * Re-reviews held until main has checked whether only the base changed
   * under the reviewed change (`baseOnlyState` "unchecked") — never a run.
   */
  baseChecks: AgentJob[];
  /** Why each PR the agent leaves alone is idle — shown on the Board's Idle column. */
  idle: Map<string, string>;
  /**
   * When each PR waiting to settle starts by itself (ISO), by PR id — the
   * countdown on its Board card. Only PRs whose idle reason is `SETTLING_WHY`.
   */
  settling: Map<string, string>;
  /** When the first PR waiting to settle has (ISO), or null: the agent plans again then, not at the next poll. */
  wakeAt: string | null;
}

/**
 * Why your PR is not ready to merge, or null when it is: the dashboard's own
 * `canBeMerged` (not a draft, mergeable and up to date, not waiting on a stack
 * below it, approved by a human, no change request or review feedback left,
 * CI neither red nor running) and no reviewer still to answer — then each
 * switch in Settings only narrows it.
 */
export function mergeBlocker(pr: PullRequest, s: AgentSettings): string | null {
  const m = s.scenarios.merge;
  if (pr.isDraft) return "Draft";
  if (pr.blockedByStack) return "Waits for the PR below it in the stack";
  if (pr.hasConflicts) return "Has conflicts";
  if (pr.ciState === "failure") return "CI is red";
  // The rest in the one order the Board's "With reviewers" card names them too (`MERGE_HOLDS`).
  // A pending review request holds the offer only while you ask every requested reviewer to answer:
  // with that switch off GitHub's own readiness decides (creatio-playwright-tests#6509 waited on three
  // requests GitHub didn't need, the switch off).
  const hold = MERGE_HOLDS.find((h) => h.blocker && (h.key !== "reviewers" || m.requireAllReviewers) && h.holds(pr));
  if (hold?.blocker) return hold.blocker(pr);
  if (m.requireAllReviewers && pr.reviewers.some((r) => r.reviewState === "pending" || r.reviewState === "changes_requested")) return "Not every requested reviewer approved";
  const approvals = pr.reviewers.filter((r) => r.reviewState === "approved").length;
  if (m.minApprovals > 0 && approvals < m.minApprovals) return `${approvals} of ${m.minApprovals} approval${m.minApprovals === 1 ? "" : "s"}`;
  if (m.requireThreadsResolved && pr.unresolvedThreads > 0) return `${pr.unresolvedThreads} unresolved thread${pr.unresolvedThreads === 1 ? "" : "s"}`;
  if (m.requireChecksGreen && pr.checks.length > 0 && pr.ciState !== "success") return "Not every check is green";
  return null;
}

/**
 * Over the review limit — a big PR. It is reviewed all the same (the agent
 * writes no briefs: a brief before the review was a second session reading
 * the same diff, and its questions made the review session check the code
 * itself); the limit only decides whether a small PR's whole review runs on
 * Sonnet (`sonnetSmallPrs`).
 */
export function isBigPr(pr: Pick<PullRequest, "additions" | "deletions" | "changedFiles">, s: AgentSettings): boolean {
  const { maxLines, maxFiles } = s.scenarios.review;
  return pr.additions + pr.deletions > maxLines || pr.changedFiles > maxFiles;
}

/**
 * The ledger key: PR + scenario + head commit. Later stages add an activity
 * cursor (the latest reply in your threads) so a reply without a push is a
 * new key too.
 */
export function jobKey(pr: Pick<PullRequest, "id" | "headOid">, scenario: AgentScenario, cursor?: string): string {
  return `${pr.id}|${scenario}|${pr.headOid ?? "-"}${cursor ? `|${cursor}` : ""}`;
}

/**
 * The latest thing the author did after your review — a push, or an answer in
 * a thread — or null when nothing since. Your review is the latest
 * opinionated one (approve / request changes); after a plain "Comment" review
 * there is no time to compare with, and nothing triggers — unless the agent
 * published it, whose time the plan puts in (`withAgentReview`).
 */
export function authorActivitySince(
  pr: Pick<PullRequest, "viewerReviewedAt" | "viewerReviewedHead" | "lastCommitPushedAt" | "authorRepliedAt">,
): string | null {
  const since = pr.viewerReviewedAt;
  if (!since) return null;
  let latest: string | null = null;
  if (!pr.viewerReviewedHead && pr.lastCommitPushedAt && pr.lastCommitPushedAt > since) latest = pr.lastCommitPushedAt;
  if (pr.authorRepliedAt && pr.authorRepliedAt > since && (latest === null || pr.authorRepliedAt > latest)) latest = pr.authorRepliedAt;
  return latest;
}

/** What your own PR needs driving for, by the scenarios that are on. */
export function driveReasons(pr: PullRequest, s: AgentSettings): DriveReason[] {
  const out: DriveReason[] = [];
  if (s.scenarios.driveCi.mode !== "off") {
    if (pr.ciState === "failure") out.push("ci");
    if (pr.hasConflicts) out.push("conflicts");
  }
  if (s.scenarios.driveComments.mode !== "off" && (pr.hasUnaddressedChangeRequest || pr.hasUnaddressedComments)) out.push("comments");
  return out;
}

/**
 * What the plan drives your PR for by itself: change requests that were all
 * answered are no work — only the review request is missing, which the Board
 * offers — or each new head would start a run with nothing to fix, over that card.
 */
function plannedDriveReasons(pr: PullRequest, s: AgentSettings): DriveReason[] {
  const out = driveReasons(pr, s);
  return pr.answeredChangeRequests?.length ? out.filter((r) => r !== "comments") : out;
}

/**
 * What a run you ask for on your PR works on — a button, Run again, a run the
 * app's closing cut short: what the plan would drive it for now, and with
 * nothing of that a self-review. An approval's feedback only with
 * `withFeedback` — the feedback card's own button, or the Run again / recovery
 * of a run that was asked for it — and only while it is still unread: no other
 * run takes an approval's text as work.
 */
export function askedDriveReasons(pr: PullRequest, s: AgentSettings, withFeedback = false): DriveReason[] {
  const out = driveReasons(pr, s);
  if (withFeedback && pr.hasUnaddressedReviewFeedback) out.push("feedback");
  return out.length > 0 ? out : ["self"];
}

/** A first review asked of you that you haven't given — the trigger for `review` and `brief`. */
function wantsFirstReview(pr: PullRequest, s: AgentSettings): string | null {
  if (!pr.roles.includes("reviewer")) return "Not a review request";
  if (!pr.requestedOfMe && !s.scenarios.review.teamRequests) return "Asked of a team — team requests are off";
  if (pr.viewerHasReviewed) return "You already reviewed it";
  if (pr.isDraft && !s.scenarios.review.drafts) return "Draft — picked up once it's ready for review";
  return null;
}

/**
 * A PR where a base-only push may have dismissed an approval, from its state
 * alone: someone's PR you reviewed with no approval or change request of yours
 * standing — or your own PR with no approval left. Main reads the timeline once
 * per head to tell a dismissed approval from a plain comment.
 */
function mayHaveDismissed(pr: PullRequest, s: AgentSettings): "reapprove" | "reask" | null {
  const r = s.scenarios.reapprove;
  if (r.mode === "off" || pr.isDraft || !pr.headOid) return null;
  if (pr.roles.includes("author")) return r.askReviewers && !pr.hasHumanApproval ? "reask" : null;
  return pr.roles.includes("reviewed") && !pr.viewerHasReviewed ? "reapprove" : null;
}

function reapproveJob(pr: PullRequest, scenario: "reapprove" | "reask", s: AgentSettings): AgentJob {
  return {
    key: jobKey(pr, scenario),
    prId: pr.id,
    prNumber: pr.number,
    repo: pr.repo,
    url: pr.url,
    scenario,
    // Never run as a session: what it posts is the app's own, a line and a signature.
    kind: "review",
    mode: s.scenarios.reapprove.mode === "on" ? "on" : "shadow",
    createdAt: pr.createdAt,
  };
}

/** A Merge button offered on your ready PR: no session, the merge itself only on your click. */
function mergeJob(pr: PullRequest): AgentJob {
  return {
    key: jobKey(pr, "merge"),
    prId: pr.id,
    prNumber: pr.number,
    repo: pr.repo,
    url: pr.url,
    scenario: "merge",
    kind: "afterMerge",
    mode: "on",
    createdAt: pr.createdAt,
  };
}

export function planJobs(prs: readonly PullRequest[], s: AgentSettings, ctx: PlanContext): PlanResult {
  const jobs: AgentJob[] = [];
  const merges: AgentJob[] = [];
  const reapprovals: AgentJob[] = [];
  const baseChecks: AgentJob[] = [];
  const idle = new Map<string, string>();
  const settling = new Map<string, string>();
  let wakeAt: Date | null = null;
  if (!s.enabled) {
    for (const pr of prs) idle.set(pr.id, "The agent is off");
    return { jobs, merges, reapprovals, baseChecks, idle, settling, wakeAt: null };
  }
  const clock = ctx.now ?? new Date();
  // `let`: the re-review rules below read the PR with the agent's own review in it (`withAgentReview`).
  for (let pr of prs) {
    const skip = (reason: string) => idle.set(pr.id, reason);
    /**
     * A review, brief or re-review the agent would start on its own waits for
     * the PR to settle: false (with its reason) while it still moves. Drives
     * and offers never wait; nor does a run you ask for — it is no plan's —
     * nor a job the ledger already has, whose reason is the ledger's.
     */
    const settled = (key: string): boolean => {
      if (ctx.known?.(key)) return true;
      const until = settlesUntil(pr, s, clock);
      if (!until) return true;
      skip(`${SETTLING_WHY} — no push, reply or review request for ${s.limits.settleMinutes} min; the agent starts at ${localClock(until.toISOString())}`);
      settling.set(pr.id, until.toISOString());
      if (!wakeAt || until < wakeAt) wakeAt = until;
      return false;
    };
    if (pr.isIgnored) {
      skip("Ignored");
      continue;
    }
    if (s.repos.length > 0 && !s.repos.some((r) => r.toLowerCase() === pr.repo.toLowerCase())) {
      skip("Not one of the agent's repositories");
      continue;
    }
    const dismissed = mayHaveDismissed(pr, s);
    const dismissedState = dismissed ? (ctx.reapproveState?.(pr, dismissed) ?? "pass") : "pass";
    if (dismissed && dismissedState !== "pass") reapprovals.push(reapproveJob(pr, dismissed, s));
    // Someone's PR: while that is open, a review of its head would only repeat
    // the approval the base took away. Your PR goes on below — re-asking your
    // reviewers stands beside driving it.
    if (dismissed === "reapprove" && dismissedState !== "pass") {
      skip(dismissedState === "same" ? "Only the base changed since your approval" : "Checking whether only the base changed since your approval");
      continue;
    }
    if (pr.roles.includes("author")) {
      // An SDLC orchestrator run has it: everything a run here would do is that run's job.
      const orchestrated = ctx.orchestrated?.(pr) ?? null;
      if (orchestrated) {
        // Its run waits for someone to merge it: once it is ready, the Merge
        // button is yours as on any PR of yours — an offer starts no session.
        if (s.scenarios.merge.mode !== "off" && !mergeBlocker(pr, s)) {
          merges.push(mergeJob(pr));
          continue;
        }
        skip(`Yours — ${orchestrated}`);
        continue;
      }
      // A layer of a stack that conflicts with its base: only a rebase of the
      // stack mends it — a merge of the base in would break the linear history
      // the stack needs to merge — and the agent never rebases or force-pushes.
      if (pr.stack && pr.hasConflicts) {
        skip(`Yours — in a stack with conflicts; ${STACK_REBASE_HINT}`);
        continue;
      }
      // Your own PRs: driven to green when something is wrong, a Merge button once they're ready.
      const reasons = plannedDriveReasons(pr, s);
      if (reasons.length > 0) {
        if (pr.isDraft) {
          skip("Yours — a draft; the agent drives it once it is ready for review");
          continue;
        }
        if (pr.isCrossRepository) {
          skip("Yours, from a fork — the agent pushes only to branches of the repository itself");
          continue;
        }
        if (ctx.hasOwnSession(pr)) {
          skip(OWN_SESSION_WHY);
          continue;
        }
        const exhausted = ctx.driveExhausted?.(pr) ?? null;
        if (exhausted) {
          skip(exhausted);
          continue;
        }
        // In a stack, the lowest broken layer first: what breaks a layer usually
        // comes from below, and a fix there rebases this one anyway.
        const below = brokenLayerBelow(pr, prs, (p) => p.roles.includes("author") && !p.isDraft && (p.hasConflicts || plannedDriveReasons(p, s).length > 0));
        if (below) {
          skip(`Yours — #${below.number} below it in the stack comes first`);
          continue;
        }
        // On only when every reason's scenario is On; one Shadow reason makes the run Shadow.
        const modes = reasons.map((r) => (r === "comments" ? s.scenarios.driveComments.mode : s.scenarios.driveCi.mode));
        const cursor = [reasons.join("+"), reasons.includes("comments") ? (pr.reviewerRepliedAt ?? "-") : ""].filter(Boolean).join("@");
        jobs.push({
          key: jobKey(pr, "drive", cursor),
          prId: pr.id,
          prNumber: pr.number,
          repo: pr.repo,
          url: pr.url,
          scenario: "drive",
          kind: "drive",
          mode: modes.every((m) => m === "on") ? "on" : "shadow",
          createdAt: pr.createdAt,
          reasons,
        });
        continue;
      }
      const blocker = mergeBlocker(pr, s);
      if (blocker) {
        // Not ready yet, nothing broken: a self-review of this head before reviewers see
        // it — the review in dry run, its findings validated, the confirmed ones fixed.
        const noSelf = selfReviewBlock(pr, s, ctx);
        if (!noSelf) {
          jobs.push({
            key: jobKey(pr, "drive", "self"),
            prId: pr.id,
            prNumber: pr.number,
            repo: pr.repo,
            url: pr.url,
            scenario: "drive",
            kind: "drive",
            mode: s.scenarios.selfReview.mode === "on" ? "on" : "shadow",
            createdAt: pr.createdAt,
            reasons: ["self"],
          });
          continue;
        }
        const toAsk = reviewersToAskAgain(pr);
        const why = toAsk.length > 0 ? `ask ${toAsk.join(", ")} to review again` : `${blocker.charAt(0).toLowerCase()}${blocker.slice(1)}`;
        skip(noSelf === "self-reviewed at this head" ? `Yours — self-reviewed; ${why}` : `Yours — ${why}`);
        continue;
      }
      if (s.scenarios.merge.mode === "off") {
        skip("Yours — ready; merge offers are off");
        continue;
      }
      merges.push(mergeJob(pr));
      continue;
    }
    // Reviewed before: a re-review once the author answers — a push, a reply in
    // a thread — or asks you again. The cursor (that moment) makes each answer
    // its own ledger key, so a reply without a push is new work too. A review
    // the agent published counts as yours, a plain "Comment" too. A head
    // gets one full re-review: once one went over it (`reviewedHead`), a later
    // answer or request on that head is checked over your threads only.
    const agentReview = pr.viewerHasReviewed ? null : (ctx.agentReviewed?.(pr) ?? null);
    if (agentReview) pr = withAgentReview(pr, agentReview);
    if (pr.viewerHasReviewed) {
      const rr = s.scenarios.rereview.mode;
      if (rr === "off") {
        skip("Reviewed — re-reviews are off");
        continue;
      }
      const asked = pr.roles.includes("reviewer") && (pr.requestedOfMe || s.scenarios.review.teamRequests);
      const since = authorActivitySince(pr);
      if (!asked && !since) {
        skip("Reviewed — nothing new from the author since");
        continue;
      }
      // The agent's review went out on this very head and the author has done
      // nothing since: a request still standing — a team's may outlive a
      // member's review — asks for nothing that review didn't answer.
      if (agentReview && !since && pr.viewerReviewedHead) {
        skip("Reviewed by the agent on this head — nothing new from the author since");
        continue;
      }
      // Asked again with nothing new while your approval stands on this very
      // head: a re-review could only approve again, and "Approve again" answers
      // the request in one line. Asked again after a change request, it runs —
      // the request is the author saying "look again", even with no push or
      // thread reply the poll can see; once per head and request.
      if (!since && pr.viewerReviewedHead && pr.viewerApproved) {
        skip("Asked again — your approval stands on this head and the author hasn't answered since");
        continue;
      }
      if (pr.isDraft && !s.scenarios.review.drafts) {
        skip("Draft — picked up once it's ready for review");
        continue;
      }
      if (ctx.hasOwnSession(pr)) {
        skip(OWN_SESSION_WHY);
        continue;
      }
      // A push and nothing else since your review: it may be the change you
      // reviewed on a new base — GitHub rebasing a stack after a lower layer
      // merged, the base merged in. Main checks that in your clone first.
      const replied = pr.authorRepliedAt !== null && pr.viewerReviewedAt !== null && pr.authorRepliedAt > pr.viewerReviewedAt;
      if (!asked && !replied && pr.viewerReviewedOid && pr.headOid) {
        const state = ctx.baseOnlyState?.(pr) ?? "changed";
        if (state === "same") {
          skip("Reviewed — only the base changed under your review since");
          continue;
        }
        if (state !== "changed") {
          baseChecks.push({ key: jobKey(pr, "rereview", "base"), prId: pr.id, prNumber: pr.number, repo: pr.repo, url: pr.url, scenario: "rereview", kind: "rereview", mode: rr, createdAt: pr.createdAt });
          skip("Reviewed — checking whether only the base changed under your review");
          continue;
        }
      }
      const rereviewKey = jobKey(pr, "rereview", `${asked ? "asked" : "reply"}@${since ?? "-"}`);
      if (!settled(rereviewKey)) continue;
      jobs.push({
        key: rereviewKey,
        prId: pr.id,
        prNumber: pr.number,
        repo: pr.repo,
        url: pr.url,
        scenario: "rereview",
        kind: "rereview",
        mode: rr,
        createdAt: pr.createdAt,
        // The key stays the trigger's either way: a full run's own trigger never comes back as a light one.
        ...(ctx.reviewedHead?.(pr) ? { threadsOnly: true as const } : {}),
      });
      continue;
    }
    const notWanted = wantsFirstReview(pr, s);
    if (notWanted) {
      skip(notWanted);
      continue;
    }
    if (ctx.hasOwnSession(pr)) {
      skip(OWN_SESSION_WHY);
      continue;
    }
    // Big or small, straight to the review: the agent writes no briefs.
    const mode = s.scenarios.review.mode;
    if (mode === "off") {
      skip("Reviews are off");
      continue;
    }
    if (!settled(jobKey(pr, "review"))) continue;
    jobs.push({ key: jobKey(pr, "review"), prId: pr.id, prNumber: pr.number, repo: pr.repo, url: pr.url, scenario: "review", kind: "review", mode, createdAt: pr.createdAt });
  }
  // A session works in a clone of the PR's repository: without one the PR
  // waits and says so. Offers (merge, re-approve) need no session.
  const byId = new Map(prs.map((p) => [p.id, p]));
  const runnable = jobs.filter((job) => {
    const pr = byId.get(job.prId);
    const why = pr ? (ctx.noCheckout?.(pr) ?? null) : null;
    if (why) {
      idle.set(job.prId, why);
      settling.delete(job.prId);
    }
    return !why;
  });
  runnable.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  // TypeScript can't see the closure assign it.
  const wake = wakeAt as Date | null;
  return { jobs: runnable, merges, reapprovals, baseChecks, idle, settling, wakeAt: wake ? wake.toISOString() : null };
}

/** `{url}` filled in; an empty template falls back to the given default. */
export function renderAgentPrompt(template: string, fallback: string, url: string): string {
  return (template.trim() || fallback).split("{url}").join(url);
}
