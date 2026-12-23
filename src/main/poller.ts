/**
 * Single in-process poller for the desktop app.
 *
 * Replaces the Next server's singleton poller + SSE broadcast: one timer in the
 * main process queries the configured hosts, then hands the result to the host
 * (main.ts) via callbacks, which `webContents.send`s it to the renderer.
 *
 * Three budget-saving behaviours keep a shared `gh` token from being exhausted
 * (the per-user GraphQL budget is spent by every client on the token, not just
 * this app — and a github.com tick costs ~20 points for ten-odd PRs (it cost
 * 270 while every search carried the full PR selection, see `fetchHost`), vs
 * only a few on a GHE host):
 *
 *  - **Idle gating** — the injected `planPoll()` either parks a tick (machine
 *    asleep, or a hidden / minimized window with no notification able to reach
 *    the user — nothing a fetch found could be shown to anybody) or lets it run
 *    with a `presenceFactor` that stretches the unforced floors as input-idle
 *    time grows (see `shared/idle-gate.ts`). It is deliberately a ramp and not a
 *    cutoff: input idle time cannot tell "reading the dashboard hands-free"
 *    apart from "left the building", and the old cutoff made the first look like
 *    the second — the window sat on arbitrarily stale data while being read.
 *    `wake()` (wired to focus/resume) forces an immediate fetch on return.
 *  - **Per-host spacing** — each host is fetched on its own cadence; expensive
 *    hosts (high GraphQL cost) get a higher minimum interval so the shared
 *    budget survives other clients. A host not due this tick keeps its last
 *    result in the snapshot.
 *  - **No-change backoff** — per host: after several consecutive fetches that
 *    returned the same PRs, that host's base interval is stretched (×16 at
 *    most, ×2 while it has a hot PR — the notifications detector never sees CI,
 *    pushes or your own activity), and reset on any change or an explicit
 *    refresh/wake.
 *  - **Hotness floor** — an expensive host with no hot PRs (nothing red,
 *    pending, unresolved or recently touched) gets its floor stretched; a quiet
 *    dashboard costs far less than an active one.
 *  - **Budget reserve and reset wait** — the budget is per account, so other
 *    `gh` clients (scheduled routines, the app on another machine) can spend it
 *    in bursts. The app stops polling a host once only `BUDGET_RESERVE_RATIO`
 *    of it is left, and a spent budget (`RateLimitedError`) holds the host until
 *    exactly its reset — no retries before it, one fetch right after — while the
 *    banner shows when data resumes instead of a failure.
 *  - **Notifications detector** — a cheap REST `/notifications` probe on the
 *    separate `core` budget gates the expensive GraphQL hydrate: human activity
 *    on a tracked PR forces an immediate fetch, so the dashboard stays reactive
 *    without polling GraphQL hard (see `shared/notifications.ts`).
 *
 * Deliberately free of Electron imports so it stays unit-testable; settings
 * loading, token resolution, the state-file path, the app version and the
 * idle-gate predicate are all injected.
 */

import { ConfigError } from "../shared/config";
import { fetchHost, RateLimitedError, sameTeamRequests, type TeamRequestMemory } from "../shared/github";
import { loadTeamRequests, saveTeamRequests, type TeamRequestStore } from "./team-requests";
import type { PollPlan } from "../shared/idle-gate";
import { JIRA_ERROR_DETAIL_SEP } from "../shared/jira";
import { applyIgnored } from "../shared/ignored";
import { DEFAULT_POLL_INTERVAL_MS, probeNotifications } from "../shared/notifications";
import type { NotifState } from "../shared/notifications";
import { isStalePr } from "../shared/stale";
import { applyActivity } from "../shared/state";
import { UPSOURCE_HOST_LABEL } from "../shared/upsource";
import type { UpsourceSource } from "./upsource";
import type { TaskPrSource } from "./task-prs";
import type {
  DashboardResponse,
  HostConfig,
  HostError,
  JiraHealth,
  PullRequest,
  RateLimitInfo,
  Settings,
} from "../shared/types";

export interface PollerOptions {
  /** Loads current settings; may throw ConfigError (invalid file). */
  loadSettings: () => Settings;
  /** Resolves settings into fetch-ready hosts; may throw ConfigError (gh auth). */
  toHostConfigs: (settings: Settings) => HostConfig[];
  /** Path of the "seen" state store. */
  statePath: string;
  /** Path of the "ignored" state store (hidden PRs). */
  ignoredStatePath: string;
  /**
   * Path of the remembered team review requests (`main/team-requests.ts`),
   * kept across restarts. Omitted → they are remembered for the app run only.
   */
  teamRequestsPath?: string;
  /** Running app version, stamped into each snapshot. */
  appVersion: string;
  /** Called with each changed snapshot. */
  onSnapshot: (snapshot: DashboardResponse) => void;
  /** Called when configuration is broken (e.g. a host isn't authenticated). */
  onConfigError: (message: string) => void;
  /**
   * Optional idle gate. `park` skips the network entirely (machine asleep, or a
   * hidden window with no deliverable notification) — `wake()` forces a catch-up
   * fetch when the user returns. `run` carries a `presenceFactor` that stretches
   * every unforced per-host floor, so freshness degrades gradually with
   * input-idle time instead of stopping dead. Omitted → always full cadence.
   *
   * Receives the settings this tick already loaded, so the gate can read
   * notification preferences without a second synchronous `settings.json` read.
   */
  planPoll?: (settings: Settings) => PollPlan;
  /** Host fetcher — defaults to the real GraphQL `fetchHost`; PRD_MOCK swaps in fixtures. */
  fetchHostFn?: typeof fetchHost;
  /**
   * Optional enricher run over the assembled PRs each tick — used to resolve the
   * Jira summaries and parent keys the group headings show. Best-effort: it must
   * not throw (the poller calls it inside a try/catch regardless). No-op when
   * omitted.
   */
  enrichJira?: (prs: PullRequest[]) => Promise<JiraHealth | undefined | void>;
  /**
   * Cheap REST notifications detector — defaults to the real `probeNotifications`.
   * PRD_MOCK swaps in a no-op so mock mode never touches the network. Runs on the
   * `core` REST budget (separate from GraphQL) to decide whether a host is worth
   * an expensive hydrate this tick.
   */
  probeNotificationsFn?: typeof probeNotifications;
  /**
   * Upsource reviews listed next to the PRs (`main/upsource.ts`). Every tick
   * that is not parked kicks it (`force` on a manual refresh) and takes its
   * `current()` result without waiting: the source reads in the background on
   * its own schedule, and a finished read calls `rebuildSnapshot()`. Its next
   * read counts toward the tick's wake-up, so it is read on time with no
   * GitHub host due, or none configured. Omitted → no Upsource.
   */
  upsource?: UpsourceSource;
  /** The listed tasks' other PRs, read in the background (`main/task-prs.ts`); only while Jira answers, which the task blocks need. */
  taskPrs?: TaskPrSource;
  /**
   * One line per host fetch (the host, what it cost, whether its PRs changed,
   * the backoff and when it is due next) — `main.log`, so a "stale dashboard"
   * report can be checked against when each host was really read. Omitted →
   * nothing is logged.
   */
  log?: (line: string) => void;
}

const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 3_600_000;
/** Cheap "are we back yet?" cadence while the idle gate is closed (no network). */
const PARKED_INTERVAL_MS = 20_000;
/**
 * A host whose GraphQL cost per tick is at least this is "expensive" and gets a
 * higher minimum interval, so a shared per-user token survives other clients
 * spending the same budget. Measured 2026-10-05 with ids-only searches plus one
 * read by id: github.com 20 points for 9 PRs (nine searches at 1 point, then
 * ~1.2 per PR), a GHE host 7 for 14 PRs — so 10 keeps GHE on the base cadence
 * it had while it cost 1–3, and github.com on the expensive floor.
 */
const EXPENSIVE_COST = 10;
/** Minimum spacing for an expensive host (github.com) with hot PRs. */
const EXPENSIVE_FLOOR_MS = 300_000; // 5 min
/**
 * When an expensive host has *no* hot PRs (nothing red, pending, unresolved or
 * recently touched), its floor is stretched by this factor — the dashboard is
 * quiet, so trade freshness for budget. Human activity still surfaces instantly
 * via the notifications detector; this only governs the unforced GraphQL floor.
 */
const EXPENSIVE_COLD_FACTOR = 4; // 20 min
/** A PR updated within this window counts as "hot" (worth a tight cadence). */
const RECENT_ACTIVITY_MS = 30 * 60 * 1000;
/**
 * Share of a host's hourly budget this app leaves untouched for the other `gh`
 * clients on the same account (scheduled routines and the sessions they start,
 * another machine running this app). Those spend in bursts this app cannot
 * predict or prevent; what it can do is not be the one that takes the last
 * points, so the tools doing real work keep running.
 */
const BUDGET_RESERVE_RATIO = 0.1;
/**
 * Slack after a budget's reset time before the next attempt: `resetAt` has
 * one-second resolution and the two clocks are not in step, so fetching at the
 * exact second can still land in the old window and be refused again.
 */
const RESET_MARGIN_MS = 5_000;
/** Stretch the base interval only after this many consecutive unchanged ticks. */
const IDLE_BACKOFF_AFTER = 2;
/**
 * How long a PR closed from the app stays off the dashboard even while the
 * search still returns it — GitHub's index usually catches up within a minute.
 */
const CLOSED_PR_HIDE_MS = 10 * 60 * 1000;
/** Cap on the no-change backoff multiplier. */
const IDLE_BACKOFF_MAX_FACTOR = 16;
/**
 * Cap on that multiplier for a host with a hot PR (CI running or red, an open
 * thread, a recent update). Those are the changes the notifications detector
 * cannot see — CI, a push, a dismissed review, anything you did yourself raise
 * no notification for you — so the GraphQL poll is the only way they arrive,
 * and a 16× stretch kept a cheap GHE host on 16-minute-old data (2026-12-01,
 * creatio-ui#4603). Expensive hosts take their own floor and ignore the backoff.
 */
const HOT_BACKOFF_MAX_FACTOR = 2;

/**
 * Stable hash over the fields that drive the UI. Deliberately excludes
 * `fetchedAt` so that "nothing actually changed" ticks don't push a fresh
 * payload to the renderer.
 *
 * `trackComments` mirrors the setting of the same name and defaults to ON, which
 * is the safe default here (unlike `applyActivity`, where a defaulted flag would
 * silently re-enable the feature): hashing MORE can only cost an extra emit,
 * never a lost one.
 */
export function hashSnapshot(s: DashboardResponse, { trackComments = true } = {}): string {
  const lite = s.pullRequests.map((p) => [
    p.id,
    p.updatedAt,
    // The PR agent keys its ledger on the head commit; a push moves updatedAt
    // too, but the agent must not depend on that coincidence.
    p.headOid,
    // The unread channel's raw input, and nothing renders it — the renderer's
    // only read is the mark-seen payload — so with the setting off (where
    // `applyActivity` holds `hasNewActivity` false) a change in it alone shows
    // the user nothing. Dropped from the hash there.
    //
    // Do not read that as "comments stop pushing snapshots": GitHub bumps a PR's
    // `updatedAt` when a comment lands, and `updatedAt` is hashed right above
    // because the card renders it ("2h ago") and the sorts order by it. So a real
    // new comment still re-emits, and this only covers a count that moves on its
    // own. The load-bearing part of the flag is the envelope below, which makes
    // toggling the setting push exactly one snapshot.
    //
    // Dropping the count does mean the renderer's copy can lag, so `markSeen`
    // must not write it back — it would lower the baseline; see markSeen, which
    // takes the same flag. `unresolvedThreads` below stays hashed: threads are
    // work owed, and the setting deliberately leaves them live.
    trackComments ? p.totalComments : 0,
    p.unresolvedThreads,
    p.ciState,
    p.reviewDecision,
    p.hasHumanApproval,
    p.hasNewActivity,
    p.needsAttention,
    // Read by the notifier (notify.ts) for the returned_to_me transition, and it
    // does NOT move needsAttention on every PR: for one that already needs
    // attention through an outstanding request, this flag can flip on its own,
    // so without it here the tick wouldn't re-emit and the toast would be lost.
    // It also drives the card's "↩ Back to you" badge and the action sort.
    p.returnedToMe,
    p.failingChecks.length,
    p.pendingChecks.length,
    p.checks.length,
    p.awaitingReview,
    p.hasUnaddressedChangeRequest,
    // Sibling of hasUnaddressedChangeRequest and read by the notifier
    // (notify.ts) — hash it too, so a tick whose only delta is a new
    // unanswered comment still pushes a snapshot and fires the notification.
    p.hasUnaddressedComments,
    p.hasUnaddressedReviewFeedback,
    // The Board's "Approved with feedback" card lists these, and "Mark as read"
    // marks only what that card showed: a second approval, or an edit, may move
    // nothing else on the PR — a reaction or a review edit doesn't bump updatedAt.
    (p.reviewFeedback ?? []).map((f) => `${f.reviewId}@${f.updatedAt}:${f.ackBeforeEdit ? 1 : 0}`).join(","),
    p.isBehindBase,
    // A PR named "merge first" in the description merging moves nothing on this
    // one, yet its card must turn ready again.
    (p.waitsForPrs ?? []).map((r) => `${r.repo}#${r.number}`).join(","),
    p.canBeMerged,
    // Flips on the clock alone — a PR nobody touches crosses the threshold with
    // no other field moving, and its badge and close action must still appear.
    p.isStale,
    // Also read by the notifier (notify.ts) — it detects the reviewer-added
    // transition (`isReviewer && !wasReviewer` -> review_requested) from roles.
    // Being added as an additional reviewer to an already-tracked PR may not
    // move any other hashed field, so hash roles too or that toast can be lost.
    // Sorted so the hash tracks role *membership*, not the producer's ordering —
    // a reordering alone must not force a spurious re-emit.
    [...p.roles].sort().join(","),
    // Read by the view filter (pr-filter.ts) — it decides whether the card is on
    // screen at all while "Hide my approvals" is on. In practice it only ever
    // moves together with `updatedAt` (submitting or dismissing a review bumps
    // it), but that is GitHub's timestamp semantics, not an invariant of ours:
    // hashing the field the consumer actually reads is what the two rules above
    // do, and it costs nothing.
    p.viewerApproved,
    // Same reason as returnedToMe above, and it needs its own entry for the same
    // reason: on a PR that already needs attention through returnedToMe, this
    // flag can flip on its own without moving `needsAttention`, and it drives the
    // card accent and the action sort — so without it the tick doesn't push and
    // the card lags a poll behind.
    p.myReReviewDue,
    p.isDraft,
    p.isIgnored,
    p.parentKey,
    // Both group headings render "key · summary" — a renamed issue or parent
    // task must re-emit or the heading goes stale until an unrelated field
    // changes. Same for the recovery direction: a tick where Jira was
    // unreachable leaves these null, and the tick that resolves them may move
    // nothing else at all, so unhashed the heading would sit on the bare key
    // until some unrelated PR field happened to change.
    p.parentSummary,
    p.issueSummary,
    p.issueStatus,
    // The epic above a subtask's task decides which cluster the PR joins.
    p.grandparentKey,
    p.grandparentSummary,
    // The stack badge, its menu and the list order read these;
    // the bottom PR merging moves nothing else on the PR above it.
    p.stack
      ? `${p.stack.number}:${p.stack.position}/${p.stack.size}:` +
        p.stack.entries.map((e) => `${e.position}#${e.number}${e.state}${e.title}`).join(",")
      : "",
    // An Upsource review's card reads these; a reviewer accepting moves no
    // GitHub-shaped field above but `updatedAt`, which Upsource may not bump.
    p.upsource ? JSON.stringify(p.upsource) : "",
  ]);
  return JSON.stringify({
    prs: lite,
    errors: s.errors,
    version: s.version,
    taskPrs: s.taskPrs,
    // Hashed so flipping the setting pushes exactly one snapshot: turning
    // tracking back on has to reach the renderer even on a tick where no PR
    // field moved, or the chip would stay missing until something else changed.
    trackComments,
    // Include the message, not just the state: an "error" whose text changes
    // between ticks must still push a fresh snapshot so the banner isn't stale.
    // The source too: the banner for a rejected credential names which one.
    jira: {
      state: s.jiraHealth?.state,
      message: stableJiraMessage(s.jiraHealth?.message),
      source: s.jiraHealth?.source,
    },
  });
}

/**
 * Change-detection view of the Jira health message. Jira HTTP errors append up
 * to 200 chars of response body after an " — " separator (see fetchTokenChunk), and
 * that body can vary per response (request ids, retry hints). Hashing the raw
 * text would re-emit a snapshot (and re-render, re-plan the agent) every
 * tick over Jira noise alone. Keep the stable
 * prefix ("Jira HTTP 429 …"); genuinely different failures still differ there.
 */
export function stableJiraMessage(message: string | undefined): string | undefined {
  return message?.split(JIRA_ERROR_DETAIL_SEP)[0];
}

/**
 * Whether a fetch of this host sends any search: a host with neither listed
 * repos nor `allRepos` is skipped by `fetchHost`, spends nothing, and has no
 * inbox worth probing.
 */
function searchesHost(h: HostConfig): boolean {
  return h.allRepos === true || h.repos.length > 0;
}

/**
 * Minimum spacing before a host may be fetched again, from its last rate-limit
 * reading. Expensive hosts get a floor so the shared token keeps headroom for
 * other clients; otherwise the remaining safe ticks are spread across the window
 * to the reset. Never below the (possibly backed-off) base; capped at 1 h.
 *
 * Cheap hosts use `baseMs` (which may include the no-change backoff) as their
 * floor. Expensive hosts use `EXPENSIVE_FLOOR_MS` as floor regardless of
 * backoff — the 5-min cadence was chosen as the right budget/freshness trade-off
 * and should not be stretched by the backoff multiplier.
 *
 * The idle gate's presence factor deliberately does NOT belong here: it is
 * applied when a slot's due-time is *evaluated* (`isHostDue`), never baked into
 * the stored interval. Baking it in would survive the user's return — a host
 * scheduled an hour out while the machine sat idle would still read as "not
 * due" after `wake()`, leaving the dashboard on hour-old data until the
 * stretched timer happened to fire.
 */
export function hostIntervalMs(rl: RateLimitInfo | null, baseMs: number, hot = true): number {
  // No reading yet (host not fetched, or no repos so no GraphQL spend): base.
  if (!rl || rl.cost <= 0 || !rl.resetAt) return Math.min(MAX_INTERVAL_MS, baseMs);
  const expensiveFloor = hot
    ? EXPENSIVE_FLOOR_MS
    : Math.min(MAX_INTERVAL_MS, EXPENSIVE_FLOOR_MS * EXPENSIVE_COLD_FACTOR);
  const floor = rl.cost >= EXPENSIVE_COST ? expensiveFloor : baseMs;
  // A reading from a window that has since reset says nothing about the budget
  // now (e.g. the fetch after the reset failed on the network): the floor.
  if (Date.parse(rl.resetAt) <= Date.now()) return Math.min(MAX_INTERVAL_MS, floor);
  const msUntilReset = Math.max(0, new Date(rl.resetAt).getTime() - Date.now());
  const safeTicks = Math.floor(usableBudget(rl) / rl.cost);
  if (safeTicks <= 0) {
    // Budget spent, or down to the reserve: the next fetch worth making is the
    // first one after the reset, so wait exactly that long (at least a minute).
    // The floor deliberately does not apply — it spaces fetches within a
    // window, and a fresh window has the whole budget.
    return Math.min(MAX_INTERVAL_MS, Math.max(60_000, msUntilReset + RESET_MARGIN_MS));
  }
  const safeMs = msUntilReset / safeTicks;
  return Math.min(MAX_INTERVAL_MS, Math.max(floor, safeMs));
}

/** Points this app may still spend before the reset: what is left minus the reserve. */
function usableBudget(rl: RateLimitInfo): number {
  const reserve = rl.limit ? Math.ceil(rl.limit * BUDGET_RESERVE_RATIO) : 0;
  return rl.remaining - reserve;
}

/**
 * Whether a reading says the next fetch would be refused: fewer points left
 * than one tick costs, and the window has not reset yet. Gates the detector's
 * forced hydrate, which otherwise bypasses the host's spacing — human activity
 * is worth spending the reserve on, but not a request that cannot succeed.
 */
export function isBudgetSpent(rl: RateLimitInfo | null, now: number): boolean {
  if (!rl || !rl.resetAt) return false;
  if (Date.parse(rl.resetAt) <= now) return false;
  return rl.remaining < Math.max(1, rl.cost);
}

/**
 * The notice for a host this app has stopped polling to leave the reserve to
 * other tools — fetched fine, but the next fetch waits for the reset. Null
 * while the host still has budget to spend.
 */
export function reserveNotice(rl: RateLimitInfo | null): HostError | null {
  if (!rl || !rl.limit || rl.cost <= 0 || !rl.resetAt) return null;
  if (usableBudget(rl) >= rl.cost) return null;
  return {
    hostLabel: rl.hostLabel,
    message: `${rl.remaining} of ${rl.limit} GraphQL points left this hour — pausing so other tools on this account keep the rest.`,
    rateLimitedUntil: rl.resetAt,
  };
}

/**
 * Whether a host has budget for work beyond its own poll: neither spent nor
 * down to the reserve left to other tools, or its window has reset since.
 */
export function hasSpareBudget(rl: RateLimitInfo | null, now: number): boolean {
  if (isBudgetSpent(rl, now)) return false;
  return !reserveNotice(rl) || Date.parse(rl!.resetAt) <= now;
}

/**
 * No-change backoff multiplier for the base interval: 1 until the stale streak
 * passes the threshold, then doubling per extra unchanged tick, capped.
 */
export function computeIdleFactor(unchangedStreak: number, hot = false): number {
  if (unchangedStreak <= IDLE_BACKOFF_AFTER) return 1;
  const cap = hot ? HOT_BACKOFF_MAX_FACTOR : IDLE_BACKOFF_MAX_FACTOR;
  return Math.min(cap, 2 ** (unchangedStreak - IDLE_BACKOFF_AFTER));
}

/**
 * Change-detection key of one host's PRs as fetched, for that host's own
 * no-change backoff. Taken before the snapshot pass annotates the PRs (Jira,
 * seen-state, ignored), so two fetches of an unchanged host read the same.
 */
export function hostPrsHash(prs: PullRequest[]): string {
  // By id: the searches' order is GitHub's, and the same PRs in another order
  // are no change.
  const byId = [...prs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return hashSnapshot({ pullRequests: byId, errors: [], rateLimits: [], fetchedAt: "", version: "" });
}

/**
 * A PR is "hot" when it's worth a tight GraphQL cadence: CI in flight or red
 * (you want to catch it going green — a change the notifications detector can't
 * see), an open review thread, or recent activity. All fields are set at map
 * time, so this is safe to evaluate before `applyActivity` runs.
 */
export function isHotPr(pr: PullRequest, now: number): boolean {
  if (pr.ciState === "pending" || pr.ciState === "failure") return true;
  if (pr.unresolvedThreads > 0) return true;
  const updated = Date.parse(pr.updatedAt);
  return Number.isFinite(updated) && now - updated <= RECENT_ACTIVITY_MS;
}

/** Whether a host has any hot PR — drives its expensive-floor cadence. */
export function hostHasHotPr(prs: PullRequest[], now: number): boolean {
  return prs.some((pr) => isHotPr(pr, now));
}

/**
 * How long a stretched tick may sleep before waking just to re-read the idle
 * time. Without it a host scheduled an hour out would keep the whole loop
 * asleep for that hour, and returning to the machine without generating a
 * focus event (moving the mouse over an already-focused window — exactly the
 * case this ramp exists for) would go unnoticed until the timer fired. Matches
 * the notifications probe's own floor, so a recheck tick doubles as the cheap
 * "did anything move?" probe rather than being pure overhead.
 */
const PRESENCE_RECHECK_MS = 60_000;

/** Last known result for one host, kept between its (spaced-out) fetches. */
interface HostSlot {
  prs: PullRequest[];
  rateLimit: RateLimitInfo | null;
  error: HostError | null;
  /** Epoch ms this host's spacing started counting from (its last fetch attempt). */
  dueFromMs: number;
  /**
   * Spacing this host earned at its last fetch, BEFORE any presence stretch.
   * Kept unstretched so a factor that no longer applies can't hold the host
   * back — see `isHostDue`.
   */
  baseIntervalMs: number;
  /** When this host's data was last actually fetched from the network. */
  fetchedAt: string;
  /** Conditional-request + watermark state for the notifications detector. */
  notif: NotifState;
  /** Epoch ms before which the notifications detector should not probe again. */
  notifNextProbeAt: number;
  /** Detector turned off for this host (no scope / unsupported) — floor-poll only. */
  notifDisabled: boolean;
  /** The host sends searches, so the detector probes it (see `searchesHost`). */
  probes: boolean;
  /**
   * Consecutive fetches of this host that returned the same PRs — its own
   * no-change backoff. Per host: a quiet github.com must not stretch a GHE host
   * whose PRs move, and recheck ticks (no fetch) never count.
   */
  unchangedStreak: number;
  /** `hostPrsHash` of the last successful fetch; "" before the first. */
  prsHash: string;
}

/** Fresh per-host detector state (before the first probe). */
function initialNotif(): NotifState {
  return { lastModified: null, watermark: null };
}

/**
 * Whether a host's spacing has elapsed, with the presence factor applied at
 * evaluation time rather than at scheduling time. That ordering is the whole
 * point: when the user comes back, the factor drops to 1 and the host is
 * measured against its own unstretched interval again, so it becomes due
 * immediately instead of waiting out a stretch that no longer describes
 * reality.
 */
export function isHostDue(slot: HostSlot, now: number, presenceFactor: number): boolean {
  const stretched = Math.min(MAX_INTERVAL_MS, slot.baseIntervalMs * presenceFactor);
  return now >= slot.dueFromMs + stretched;
}

/**
 * How long the loop may sleep: the soonest per-host due time under the current
 * stretch, clamped to [MIN, MAX]; `fallbackMs` when there are no hosts.
 *
 * While a stretch is in effect the wait is additionally capped at
 * `PRESENCE_RECHECK_MS`. Without that cap a deeply stretched host would hold
 * the whole loop asleep for an hour, and returning to an already-focused
 * window — which fires no `focus` event, so no `wake()`, which is exactly the
 * hands-free case this ramp exists for — would go unnoticed until the timer
 * fired. The recheck tick re-reads the idle time and runs the cheap
 * notifications probe, so it is not pure overhead: it is what keeps the probe
 * at its own ~60s cadence instead of inheriting the stretched one.
 */
export function computeNextWakeMs(
  slots: Iterable<
    Pick<HostSlot, "dueFromMs" | "baseIntervalMs"> &
      Partial<Pick<HostSlot, "probes" | "notifDisabled" | "notifNextProbeAt">>
  >,
  now: number,
  presenceFactor: number,
  fallbackMs: number,
): number {
  let soonest: number | null = null;
  for (const slot of slots) {
    const stretched = Math.min(MAX_INTERVAL_MS, slot.baseIntervalMs * presenceFactor);
    let wait = Math.max(0, slot.dueFromMs + stretched - now);
    // The notifications probe runs on a tick, so the loop wakes for it too:
    // without this it ran only when some host was due anyway, and a host
    // backed off for minutes heard of new activity minutes late.
    if (slot.probes && !slot.notifDisabled && slot.notifNextProbeAt !== undefined) {
      wait = Math.min(wait, Math.max(0, slot.notifNextProbeAt - now));
    }
    if (soonest === null || wait < soonest) soonest = wait;
  }
  if (soonest === null) return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, fallbackMs));
  if (presenceFactor > 1) soonest = Math.min(soonest, PRESENCE_RECHECK_MS);
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, soonest));
}

export class Poller {
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private intervalMs = 60_000;
  private currentSnapshot: DashboardResponse | null = null;
  private currentConfigError: string | null = null;
  private lastHash = "";
  /** Per-host last result + next-due time, keyed by graphqlUrl. */
  private readonly hostSlots = new Map<string, HostSlot>();
  /** PRs closed from the app, by id → epoch ms until which they stay hidden. */
  private readonly closedIds = new Map<string, number>();
  // Serializes ticks so a manual refresh can't interleave with a timer tick.
  private inFlight: Promise<void> | null = null;
  /** A source finished a read during a tick: build the snapshot once more after it. */
  private rebuildPending = false;
  private readonly firstReady: Promise<void>;
  private resolveFirst: () => void = () => {};
  /** Remembered team review requests per host (`graphqlUrl`); loaded on first use. */
  private teamRequests: TeamRequestStore | null = null;

  constructor(private readonly options: PollerOptions) {
    this.firstReady = new Promise<void>((resolve) => {
      this.resolveFirst = resolve;
    });
  }

  private teamStore(): TeamRequestStore {
    if (this.teamRequests === null) {
      const file = this.options.teamRequestsPath;
      this.teamRequests = file ? loadTeamRequests(file) : {};
    }
    return this.teamRequests;
  }

  /**
   * Keeps a host's team requests after a read, and writes them out only when
   * their PRs or teams changed: `seenAt` moves on every read while a team
   * request is open, and a write per poll buys nothing but the cap's order.
   */
  private rememberTeamRequests(graphqlUrl: string, memory: TeamRequestMemory | undefined): void {
    if (!memory) return;
    const store = this.teamStore();
    const changed = !sameTeamRequests(store[graphqlUrl] ?? {}, memory);
    store[graphqlUrl] = memory;
    if (!changed) return;
    const file = this.options.teamRequestsPath;
    if (!file) return;
    try {
      saveTeamRequests(file, store);
    } catch (e) {
      this.options.log?.(`team requests: write failed: ${(e as Error).message}`);
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.runTickThenSchedule();
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Forces an immediate poll of every host (coalesced with any in-flight tick),
   * resets the backoff and reschedules. For explicit user intent — manual
   * Refresh and settings save — so it bypasses per-host spacing.
   */
  async refresh(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.resetBackoff();
    await this.runTickThenSchedule(true);
  }

  /**
   * Wakes the poller from idle (window focus / system resume): an immediate
   * tick that still respects per-host spacing, with the backoff reset so the
   * user sees fresh data without dragging an expensive host on every focus.
   */
  async wake(): Promise<void> {
    if (!this.started) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.resetBackoff();
    await this.runTickThenSchedule(false, true);
  }

  /**
   * Clears every host's no-change backoff (explicit refresh, wake). A host held
   * for its budget keeps its wait: that interval runs to the reset, not from a
   * backoff, and recomputing it from now would land before the reset.
   */
  private resetBackoff(): void {
    const now = Date.now();
    for (const slot of this.hostSlots.values()) {
      slot.unchangedStreak = 0;
      if (reserveNotice(slot.rateLimit) || isBudgetSpent(slot.rateLimit, now)) continue;
      slot.baseIntervalMs = Math.min(slot.baseIntervalMs, this.unstretchedBaseMs(slot));
    }
  }

  /** A host's spacing with no backoff, from its last reading. */
  private unstretchedBaseMs(slot: HostSlot): number {
    return hostIntervalMs(slot.rateLimit, this.intervalMs, hostHasHotPr(slot.prs, Date.now()));
  }

  getSnapshot(): DashboardResponse | null {
    return this.currentSnapshot;
  }

  /**
   * Drops a PR the app itself just closed, at once and for the next few
   * minutes. GitHub's search index lags a close: the `is:open` searches keep
   * returning the PR for a while, so a refresh right after the close would put
   * its card straight back and the close would look like it did nothing.
   */
  forgetClosed(id: string, now = Date.now()): void {
    this.closedIds.set(id, now + CLOSED_PR_HIDE_MS);
    for (const slot of this.hostSlots.values()) slot.prs = slot.prs.filter((p) => p.id !== id);
    const snap = this.currentSnapshot;
    if (!snap || !snap.pullRequests.some((p) => p.id === id)) return;
    this.currentSnapshot = { ...snap, pullRequests: snap.pullRequests.filter((p) => p.id !== id) };
    this.options.onSnapshot(this.currentSnapshot);
  }

  getConfigError(): string | null {
    return this.currentConfigError;
  }

  /** Resolves once the first tick has completed (snapshot OR config error). */
  awaitFirstTick(): Promise<void> {
    return this.firstReady;
  }

  /**
   * Builds the snapshot again from what is already here — for a source that
   * finished a read on its own (Upsource). During a tick it runs once more
   * right after it, so the result is never folded into a tick that started
   * before it. Hosts that happen to be due are fetched as on a wake.
   */
  rebuildSnapshot(): void {
    if (this.inFlight) {
      this.rebuildPending = true;
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    void this.runTickThenSchedule(false, true);
  }

  private runTickThenSchedule(force = false, skipIdleGate = false): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const run = this.tick(force, skipIdleGate)
      .then((nextMs) => {
        this.schedule(nextMs);
      })
      .catch((e) => {
        console.error("[poller] tick failed:", e);
        this.schedule(this.intervalMs);
      })
      .finally(() => {
        this.inFlight = null;
        if (this.rebuildPending) {
          this.rebuildPending = false;
          this.rebuildSnapshot();
        }
      });
    this.inFlight = run;
    return run;
  }

  private schedule(nextMs: number): void {
    this.timer = setTimeout(() => {
      void this.runTickThenSchedule();
    }, nextMs);
    // Don't keep the event loop alive solely for the poller.
    this.timer.unref?.();
  }

  /** Records the config error (once) and returns the base interval. */
  private emitConfigError(message: string): number {
    if (this.currentConfigError !== message) {
      this.currentConfigError = message;
      this.options.onConfigError(message);
    }
    this.resolveFirst();
    return this.intervalMs;
  }

  private async tick(force: boolean, skipIdleGate = false): Promise<number> {
    let settings: Settings;
    try {
      settings = this.options.loadSettings();
      this.intervalMs = Math.min(
        MAX_INTERVAL_MS,
        Math.max(MIN_INTERVAL_MS, settings.pollIntervalSeconds * 1000),
      );
    } catch (e) {
      if (e instanceof ConfigError) return this.emitConfigError(e.message);
      console.error("[poller] loadSettings failed:", e);
      this.resolveFirst();
      return this.intervalMs;
    }

    // Idle gate. `park` skips all gh/network work — nothing a fetch found could
    // reach anyone — and re-checks cheaply until we wake. Otherwise the plan's
    // presenceFactor stretches the unforced floors below rather than stopping:
    // input-idle time is the only "is the user there?" proxy available, and
    // treating it as a cutoff left the window sitting on arbitrarily old data
    // while the user was reading it. A forced tick (manual refresh) always runs
    // at full cadence.
    let presenceFactor = 1;
    if (!force && !skipIdleGate) {
      const plan = this.options.planPoll?.(settings) ?? { mode: "run" as const, presenceFactor: 1 };
      if (plan.mode === "park") {
        this.resolveFirst();
        return PARKED_INTERVAL_MS;
      }
      presenceFactor = plan.presenceFactor;
    }

    let hosts: HostConfig[];
    try {
      hosts = this.options.toHostConfigs(settings);
      // Recovering from a previous config error — clear it.
      this.currentConfigError = null;
    } catch (e) {
      if (e instanceof ConfigError) return this.emitConfigError(e.message);
      console.error("[poller] toHostConfigs failed:", e);
      this.resolveFirst();
      return this.intervalMs;
    }

    const now = Date.now();
    // Forget hosts that are no longer configured.
    const liveKeys = new Set(hosts.map((h) => h.graphqlUrl));
    for (const key of [...this.hostSlots.keys()]) {
      if (!liveKeys.has(key)) this.hostSlots.delete(key);
    }
    // Whether a host is probed follows the config as it is now: a host whose
    // last repo was removed must stop waking the loop for a probe it skips.
    for (const h of hosts) {
      const slot = this.hostSlots.get(h.graphqlUrl);
      if (slot) slot.probes = searchesHost(h);
    }

    // Cheap REST detector, before the expensive GraphQL fetch: for each host that
    // has been hydrated once, has the detector enabled and whose probe timer has
    // elapsed, ask "did a tracked PR move?" on the separate `core` budget. A yes
    // forces an immediate hydrate of that host this same tick. A forced tick
    // (manual refresh) hydrates everything anyway, so skip probing then.
    const forced = new Set<string>();
    if (!force) {
      const probeFn = this.options.probeNotificationsFn ?? probeNotifications;
      const probeHosts = hosts.filter((h) => {
        if (!searchesHost(h)) return false;
        const slot = this.hostSlots.get(h.graphqlUrl);
        return !!slot && !slot.notifDisabled && now >= slot.notifNextProbeAt;
      });
      const probes = await Promise.allSettled(
        probeHosts.map((h) => probeFn(h, this.hostSlots.get(h.graphqlUrl)!.notif)),
      );
      probes.forEach((p, i) => {
        const slot = this.hostSlots.get(probeHosts[i].graphqlUrl);
        if (!slot) return;
        if (p.status === "fulfilled") {
          slot.notif = { lastModified: p.value.lastModified, watermark: p.value.watermark };
          slot.notifNextProbeAt = now + p.value.pollIntervalMs;
          if (p.value.status === "unavailable") slot.notifDisabled = true;
          if (p.value.changed && !isBudgetSpent(slot.rateLimit, now)) {
            forced.add(probeHosts[i].graphqlUrl);
          }
          if (process.env.PRD_DEBUG) {
            console.log(
              `[notif] ${probeHosts[i].label}: ${
                p.value.status === "unavailable"
                  ? "unavailable (detector off)"
                  : p.value.changed
                    ? "CHANGED -> forcing hydrate"
                    : "no change"
              } (next probe in ${Math.round(p.value.pollIntervalMs / 1000)}s)`,
            );
          }
        } else {
          // Probe failed (network): back off one interval, stay enabled.
          slot.notifNextProbeAt = now + DEFAULT_POLL_INTERVAL_MS;
          if (process.env.PRD_DEBUG) {
            const msg = p.reason instanceof Error ? p.reason.message : String(p.reason);
            console.log(`[notif] ${probeHosts[i].label}: probe failed (${msg})`);
          }
        }
      });
    }

    // Due = never fetched, overdue, forced by the detector, or a forced tick.
    // Others reuse their last result. The presence stretch is applied HERE, not
    // when the slot was scheduled, so a factor that has since dropped back to 1
    // stops holding the host back the moment the user is active again.
    const due = hosts.filter((h) => {
      if (force || forced.has(h.graphqlUrl)) return true;
      const slot = this.hostSlots.get(h.graphqlUrl);
      return !slot || isHostDue(slot, now, presenceFactor);
    });

    // Upsource reads in the background on its own schedule: kick it on every
    // tick that got this far, the recheck ticks below included.
    this.options.upsource?.kick(force);

    // A recheck tick: nothing is due, so there is no network work and no new
    // data to assemble. Returning before the snapshot pass keeps these cheap
    // wake-ups from rebuilding and re-hashing a snapshot that cannot have
    // changed. Guarded on an existing snapshot so a zero-host first
    // tick still emits its (empty) one.
    if (!force && !skipIdleGate && due.length === 0 && this.currentSnapshot !== null) {
      this.resolveFirst();
      return this.nextWakeMs(Date.now(), presenceFactor);
    }

    const results = await Promise.allSettled(
      due.map((h) => (this.options.fetchHostFn ?? fetchHost)(h, this.teamStore()[h.graphqlUrl] ?? {})),
    );
    const fetchedNow = new Date().toISOString();
    // A host's spacing counts from when its fetch ended: a wait to a budget's
    // reset is computed from then, and counted from the tick's start it would
    // come due as much earlier as the fetch took.
    const fetchedNowMs = Date.parse(fetchedNow);
    results.forEach((result, i) => {
      const host = due[i];
      const prev = this.hostSlots.get(host.graphqlUrl);
      if (result.status === "fulfilled") {
        this.rememberTeamRequests(host.graphqlUrl, result.value.teamRequests);
        const prs = result.value.pullRequests;
        const rateLimit = searchesHost(host) ? result.value.rateLimit : null;
        const prsHash = hostPrsHash(prs);
        const unchangedStreak = prev && prev.prsHash === prsHash ? prev.unchangedStreak + 1 : 0;
        const hot = hostHasHotPr(prs, now);
        const backoff = computeIdleFactor(unchangedStreak, hot);
        const baseIntervalMs = hostIntervalMs(
          rateLimit,
          Math.min(MAX_INTERVAL_MS, this.intervalMs * backoff),
          hot,
        );
        this.hostSlots.set(host.graphqlUrl, {
          prs,
          rateLimit,
          error: reserveNotice(rateLimit),
          dueFromMs: fetchedNowMs,
          baseIntervalMs,
          fetchedAt: fetchedNow,
          notif: prev?.notif ?? initialNotif(),
          notifNextProbeAt: prev?.notifNextProbeAt ?? now + DEFAULT_POLL_INTERVAL_MS,
          notifDisabled: prev?.notifDisabled ?? false,
          probes: searchesHost(host),
          unchangedStreak,
          prsHash,
        });
        this.options.log?.(
          `poll ${host.label}: ${prs.length} PRs, ${unchangedStreak === 0 ? "changed" : `unchanged ×${unchangedStreak}`}` +
            `${force ? ", refresh" : forced.has(host.graphqlUrl) ? ", notification" : ""}` +
            `${rateLimit ? `, cost ${rateLimit.cost}, ${rateLimit.remaining}/${rateLimit.limit ?? "?"} left` : ""}` +
            `, backoff ×${backoff}${hot ? " (hot)" : ""}, spacing ${Math.round(baseIntervalMs / 1000)}s` +
            `${presenceFactor > 1 ? ` (×${presenceFactor} while you are away)` : ""}`,
        );
      } else {
        // Keep the last good PRs (better than blanking the host) and surface the
        // error. Space the retry by the last reading so an erroring expensive
        // host — e.g. rate-limited — isn't hammered. Keep the old fetchedAt since
        // the data didn't actually refresh.
        const message =
          result.reason instanceof Error ? result.reason.message : String(result.reason);
        const prs = prev?.prs ?? [];
        // A spent budget is a reading, not just an error: it says how long to
        // wait. Recording it as `remaining: 0` until `resetAt` is what makes
        // `hostIntervalMs` hold the host until the reset and the detector stop
        // forcing it — the previous reading named a window that has already
        // reset, so the host was retried on its floor all hour long. It also
        // gives an app that started inside a spent window its budget chip.
        const limited = result.reason instanceof RateLimitedError ? result.reason : null;
        const rateLimit: RateLimitInfo | null = limited?.resetAt
          ? {
              hostLabel: host.label,
              remaining: 0,
              cost: Math.max(1, prev?.rateLimit?.cost ?? 0),
              resetAt: limited.resetAt,
              limit: prev?.rateLimit?.limit,
            }
          : (prev?.rateLimit ?? null);
        this.hostSlots.set(host.graphqlUrl, {
          prs,
          rateLimit,
          error: limited
            ? { hostLabel: host.label, message, rateLimitedUntil: limited.resetAt }
            : { hostLabel: host.label, message },
          dueFromMs: fetchedNowMs,
          // A failed fetch says nothing about whether the PRs moved: the
          // streak and its backoff carry over unchanged.
          baseIntervalMs: hostIntervalMs(
            rateLimit,
            Math.min(MAX_INTERVAL_MS, this.intervalMs * computeIdleFactor(prev?.unchangedStreak ?? 0, hostHasHotPr(prs, now))),
            hostHasHotPr(prs, now),
          ),
          fetchedAt: prev?.fetchedAt ?? fetchedNow,
          notif: prev?.notif ?? initialNotif(),
          notifNextProbeAt: prev?.notifNextProbeAt ?? now + DEFAULT_POLL_INTERVAL_MS,
          notifDisabled: prev?.notifDisabled ?? false,
          probes: searchesHost(host),
          unchangedStreak: prev?.unchangedStreak ?? 0,
          prsHash: prev?.prsHash ?? "",
        });
        this.options.log?.(`poll ${host.label}: failed (${message.slice(0, 160)})`);
      }
    });

    // Upsource reviews join the list as items of their own host — as last
    // read, never waited for.
    const upsource = this.options.upsource?.current() ?? { prs: [], error: null, fetchedAt: null };

    // Assemble the snapshot from every host's latest slot (fetched + carried).
    const allPrs: PullRequest[] = [...upsource.prs];
    const errors: HostError[] = upsource.error ? [upsource.error] : [];
    // Upsource has no budget: a reading without one (`resetAt` empty) gives its
    // host pill a green dot and the time of the last read.
    const rateLimits: RateLimitInfo[] = upsource.fetchedAt
      ? [{ hostLabel: UPSOURCE_HOST_LABEL, remaining: 0, cost: 0, resetAt: "", fetchedAt: upsource.fetchedAt }]
      : [];
    const nowMs = Date.now();
    for (const [id, until] of this.closedIds) if (until <= nowMs) this.closedIds.delete(id);
    for (const slot of this.hostSlots.values()) {
      allPrs.push(...slot.prs.filter((p) => !this.closedIds.has(p.id)));
      if (slot.error) errors.push(slot.error);
      if (slot.rateLimit) rateLimits.push({ ...slot.rateLimit, fetchedAt: slot.fetchedAt });
    }

    // Stale is measured against the clock, not the fetch, so a carried-over
    // slot (a host that failed this tick) still crosses the threshold on time.
    const staleNow = Date.now();
    for (const pr of allPrs) pr.isStale = isStalePr(pr, settings.staleAfterDays, staleNow);

    try {
      await applyActivity(allPrs, this.options.statePath, {
        trackComments: settings.trackComments,
      });
    } catch (e) {
      console.error("[poller] applyActivity failed:", e);
    }

    try {
      await applyIgnored(allPrs, this.options.ignoredStatePath);
    } catch (e) {
      console.error("[poller] applyIgnored failed:", e);
    }

    // Resolve Jira summaries + parent keys for grouping (best-effort; no-op without Jira).
    let jiraHealth: JiraHealth | undefined;
    if (this.options.enrichJira) {
      try {
        jiraHealth = (await this.options.enrichJira(allPrs)) ?? undefined;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.error("[poller] enrichJira failed:", e);
        jiraHealth = { state: "error", message, queried: 0, resolved: 0 };
      }
    }

    // Only while Jira answers, and never on a host paused for its budget.
    if (jiraHealth?.state === "ok" || jiraHealth?.state === "empty") {
      const ready = hosts.filter((h) => hasSpareBudget(this.hostSlots.get(h.graphqlUrl)?.rateLimit ?? null, Date.now()));
      this.options.taskPrs?.kick(ready, allPrs);
    }

    // Attention-needing first; then by most recently updated.
    allPrs.sort((a, b) => {
      if (a.needsAttention !== b.needsAttention) return a.needsAttention ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    // The dashboard is only as fresh as its stalest host — use the oldest
    // per-host fetchedAt so "updated X ago" honestly reflects the least-recent
    // data the user is looking at.
    let oldestFetchedAt: string | undefined;
    for (const slot of this.hostSlots.values()) {
      if (!oldestFetchedAt || slot.fetchedAt < oldestFetchedAt) {
        oldestFetchedAt = slot.fetchedAt;
      }
    }

    const snapshot: DashboardResponse = {
      pullRequests: allPrs,
      errors,
      rateLimits,
      fetchedAt: oldestFetchedAt ?? new Date().toISOString(),
      version: this.options.appVersion,
      jiraHealth,
      taskPrs: this.options.taskPrs?.current(hosts, allPrs),
    };

    const hash = hashSnapshot(snapshot, { trackComments: settings.trackComments });
    this.currentSnapshot = snapshot;
    if (hash !== this.lastHash) {
      this.lastHash = hash;
      this.options.onSnapshot(snapshot);
    }
    this.resolveFirst();

    // Measured from now, not from the tick's start: a slow tick (a fetch, twg)
    // already spent part of the wait.
    return this.nextWakeMs(Date.now(), presenceFactor);
  }

  private nextWakeMs(now: number, presenceFactor = 1): number {
    const hosts = computeNextWakeMs(this.hostSlots.values(), now, presenceFactor, this.intervalMs);
    const upsourceAt = this.options.upsource?.nextDueAt() ?? null;
    if (upsourceAt === null) return hosts;
    // With no GitHub host the host wake is the poll interval anyway; with
    // idle hosts their stretched floor must not delay Upsource's own read.
    return Math.min(hosts, Math.max(MIN_INTERVAL_MS, upsourceAt - now));
  }
}
