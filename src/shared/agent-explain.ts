// The Board in plain words. Each card `stageColumns` places is said as a
// person would say it: whose move it is, what is happening, what is needed
// from you now, what to read before deciding, what each button does, and what
// happens after. The Board is laid out from these (Your turn first, then what
// needs nothing from you); the rules of where a PR stands stay in
// `agent-view.ts`. Node-free: the renderer value-imports it.

import { resultCard, type RunAsk, type RunFinding } from "./agent-result";
import type { PublishSummary } from "./agent-publish";
import { currentStep } from "./agent-stream";
import {
  answersReviewers,
  approvableReview,
  approvedHold,
  feedbackFrom,
  isFeedbackOnly,
  isNoCheckoutWhy,
  heldVerdictOf,
  isOwnSessionWhy,
  keyHead,
  queueOrder,
  reviewersToAskAgain,
  runFor,
  SETTLING_WHY,
  stageColumns,
  stageLine,
  type BoardStage,
  type StageCard,
  type StageContext,
} from "./agent-view";
import { groupLabel, parentGroupKeys } from "./pr-group";
import type { AgentAction, AgentItem, AgentState, PullRequest } from "./types";

/** Whose move it is: yours, the agent's, someone else's (the author, reviewers), or nobody's. */
/**
 * What the Board says under "Your session … holds this PR": the session is
 * yours once you write to it, so the agent's limits are gone there
 * (`TAKEOVER_RULE` in `main/agent/index.ts`) — finish it there, or archive it.
 */
export const SESSION_HELD_HINT =
  "Write to it and it follows your own rules: it can push, reply, resolve threads and re-request review itself — what it already did, the app won't post again. Archive it once you are done, and the agent takes the PR again.";

export type BoardOwner = "you" | "agent" | "others" | "done";

export interface BoardChoice {
  label: string;
  /** What pressing it does, in a sentence. */
  does: string;
  act?: AgentAction;
  /** Opens this in the browser instead of acting. */
  url?: string;
  primary?: boolean;
  /**
   * The Board draws it with its own control: a Merge with the method beside
   * it, or a switch to the Claude session of yours that holds the PR (the
   * renderer knows the sessions; this module only knows one is on it).
   */
  control?: "merge" | "session";
}

export interface BoardEntry {
  prId: string;
  card: StageCard;
  pr: PullRequest | null;
  item: AgentItem | null;
  stage: BoardStage;
  lane: "mine" | "review";
  /** "Your PR" / "You review". */
  laneLabel: string;
  owner: BoardOwner;
  /** Who the PR waits on, in words: "The author", "anna, oleg", "Reviewers". */
  waitingOn: string | null;
  number: number;
  repo: string;
  title: string;
  url: string;
  since: string;
  /** What is happening, one sentence with a subject. */
  now: string;
  /** What is needed from you now, as an instruction — null when nothing is. */
  ask: string | null;
  /** What to read before deciding. */
  read: {
    summary: string | null;
    findings: RunFinding[];
    plan: PublishSummary | null;
    asks: RunAsk[];
    error: string | null;
    questions: string[];
    /** The run's full report, when it says more than the summary. */
    report: string | null;
    /** The brief a big PR's review followed: written first, kept readable on the review's card. */
    brief: string | null;
  };
  choices: BoardChoice[];
  /** What happens after, whoever acts. */
  next: string;
  /** A run in progress: its current step and how far along. */
  progress: { step: string; done: number; total: number; activity: string | null } | null;
  /** In the line, its place (1 = next). */
  place: number;
  /**
   * Your Claude session holds the PR and the agent waits for it: the card is
   * this one line (what is wrong with the PR) plus the session's name, its
   * buttons and one hint — the full card hid which session it meant.
   */
  heldBySession?: string;
  /**
   * A short card: what happened in one line, the findings, the buttons — no
   * rows, no "then". The agent's review is on GitHub as a comment and the
   * verdict it held back is yours (`heldVerdictRun`).
   */
  compact: boolean;
  /**
   * When the agent starts this card's review by itself (ISO): a review it
   * waits on the PR to settle for. The card then shows only a countdown and
   * "Review now", which skips the wait. Null otherwise.
   */
  autoAt: string | null;
  /**
   * Your PR approved with feedback in the approval's text: who said what,
   * quoted. The card is then only these quotes and its buttons — the button
   * explains itself in its tooltip. `checked` is the agent's answer when it
   * checked the points on your ask and changed nothing. Null otherwise.
   */
  feedback: { notes: Array<{ login: string; excerpt: string; points: RunFinding[]; url: string | null }>; checked: string | null } | null;
}

/**
 * Neighbours in Your turn: the cards of one parent task that are equally ready
 * (`task` names it when there are two or more), or one card on its own.
 */
export interface YourTurnBlock {
  task: { key: string; label: string } | null;
  cards: BoardEntry[];
  /** Cards of the same task elsewhere in Your turn, at another readiness; `prId` is the nearest, below first. */
  more: { key: string; label: string; count: number; prId: string } | null;
}

export interface ExplainedBoard {
  entries: BoardEntry[];
  /** The Your-turn entries, in the same order, as the Board draws them. */
  yourTurn: YourTurnBlock[];
  /** Approvals of yours from earlier days, under Done today as "+N earlier". */
  earlier: number;
  /** Moves the agent prepared on PRs the dashboard's filters hide. */
  hiddenReady: number;
  /** Your-turn cards set aside with "Not now": back in Your turn once their PR changes. */
  aside: BoardEntry[];
}

const OWNER_ORDER: Record<BoardOwner, number> = { you: 0, agent: 1, others: 2, done: 3 };

/** Within Your turn: a move ready in one click first, then a question or a brief, a failure, then what nothing has started on. */
const KIND_RANK: Record<string, number> = { merge: 0, reapprove: 0, send: 1, push: 1, reask: 1, feedback: 1, askReview: 1, draftReview: 2, decide: 2, fix: 3, recheck: 4, review: 4, rereview: 4, fixYourself: 4, draft: 9 };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const lower = (s: string) => `${s.charAt(0).toLowerCase()}${s.slice(1)}`;

/**
 * The whole Board in plain words, every card once: Your turn first (readiest
 * first), then the agent's, others', done. With `byTask` (Jira is set up),
 * equally ready Your-turn cards of one parent task sit together.
 */
export function explainBoard(prs: readonly PullRequest[], all: readonly PullRequest[], state: AgentState, ctx: StageContext & { byTask?: boolean }): ExplainedBoard {
  const board = stageColumns(prs, all, state, ctx);
  // The queue is one queue: a card's place in it, the order the agent runs them in.
  const place = new Map(queueOrder(state.items.filter((i) => i.state === "queued")).map((i, n) => [i.runId, n + 1]));
  const entries: BoardEntry[] = [];
  for (const lane of ["mine", "review"] as const) {
    for (const col of ["you", "agent", "waiting", "done"] as const) {
      for (const card of board[lane][col]) entries.push(explainCard(card, lane, state, place));
    }
  }
  entries.sort((a, b) => OWNER_ORDER[a.owner] - OWNER_ORDER[b.owner] || rankOf(a) - rankOf(b) || (a.owner === "agent" ? agentOrder(a) - agentOrder(b) : 0) || order(a, b));
  const aside = board.aside.map((card) => explainCard(card, card.stage.lane, state, place));
  const yourTurn = yourTurnBlocks(entries.filter((e) => e.owner === "you"), ctx.byTask ? all : []);
  const ordered = [...yourTurn.flatMap((b) => b.cards), ...entries.filter((e) => e.owner !== "you")];
  return { entries: ordered, yourTurn, earlier: board.mine.earlier + board.review.earlier, hiddenReady: board.hiddenReady, aside };
}

/**
 * Puts the cards of one parent task next to each other, at the place of the
 * first of them, but only within one readiness (`rankOf`): a one-click move
 * never sinks under a review nobody started. The task's other cards are
 * counted in `more`. The Jira links are read from `all`, so a filter that hides
 * the PR on the task itself doesn't split its subtasks' PRs.
 */
function yourTurnBlocks(yours: readonly BoardEntry[], all: readonly PullRequest[]): YourTurnBlock[] {
  const keys = parentGroupKeys([...all]);
  const blocks: Array<{ key: string | null; rank: number; cards: BoardEntry[] }> = [];
  for (const e of yours) {
    const key = keys.get(e.prId) ?? null;
    const rank = rankOf(e);
    const mates = key ? blocks.find((b) => b.key === key && b.rank === rank) : undefined;
    if (mates) mates.cards.push(e);
    else blocks.push({ key, rank, cards: [e] });
  }
  return blocks.map(({ key, cards }, i) => {
    if (!key) return { task: null, cards, more: null };
    const label = groupLabel(key, all.filter((p) => keys.get(p.id) === key), "parent");
    const below = blocks.slice(i + 1).filter((b) => b.key === key);
    const above = blocks.slice(0, i).filter((b) => b.key === key);
    // The card next to this block: the first of the block below, or the last of the one above.
    const nearest = below[0]?.cards[0] ?? above.at(-1)?.cards.at(-1);
    const count = [...below, ...above].reduce((n, b) => n + b.cards.length, 0);
    return {
      task: cards.length > 1 ? { key, label } : null,
      cards,
      more: nearest ? { key, label, count, prId: nearest.prId } : null,
    };
  });
}

/**
 * A settling card's countdown in words — "in 12 min", "in less than a minute",
 * "any moment now" once the time has come (the plan starts it on its next
 * tick) — and when the words next change (ms from `nowMs`), null once they no
 * longer will. Rounded up, so "in 1 min" never shows past the time.
 */
export function autoStartIn(autoAt: string, nowMs: number): { text: string; nextInMs: number | null } {
  const left = Date.parse(autoAt) - nowMs;
  if (!Number.isFinite(left) || left <= 0) return { text: "any moment now", nextInMs: null };
  if (left < 60_000) return { text: "in less than a minute", nextInMs: left };
  const min = Math.ceil(left / 60_000);
  // The words change as `left` drops below the next whole minute — 60 s at the least, where "less than a minute" starts.
  return { text: `in ${min} min`, nextInMs: left - Math.max(min - 1, 1) * 60_000 };
}

function rankOf(e: BoardEntry): number {
  if (e.owner !== "you") return 0;
  // A review the agent finished with nothing blocking is an approval in one click, not a review nobody started.
  if (e.choices[0]?.act?.type === "approve") return KIND_RANK.reapprove;
  return KIND_RANK[e.stage.action?.kind ?? ""] ?? 5;
}

/** The agent's: what runs now, then the line in its order. */
function agentOrder(e: BoardEntry): number {
  return e.item?.state === "working" ? 0 : e.place || 1_000;
}

/** Your turn and the waiting ones: longest waiting first. Done: newest first. */
function order(a: BoardEntry, b: BoardEntry): number {
  return a.owner === "done" ? b.since.localeCompare(a.since) : a.since.localeCompare(b.since);
}

/** What the agent does on a PR, after "The agent is …". */
function doing(item: AgentItem): string {
  switch (item.scenario) {
    case "review":
      return "reviewing it";
    case "rereview":
      // Over the threads only: this commit had its full re-review already.
      return item.threadsOnly ? "checking the author's answers in your threads" : "re-reviewing it";
    case "brief":
      return "writing a brief of this big PR";
    case "drive": {
      const r = item.reasons ?? [];
      if (r.includes("self")) return "self-reviewing your PR before reviewers see it";
      if (r.includes("comments") && r.length === 1) return "answering the reviewers' comments";
      if (isFeedbackOnly(r)) return "checking the feedback in the approval";
      if (answersReviewers(r)) return "answering the reviewers' comments and the approval's feedback";
      if (r.includes("conflicts")) return "resolving the conflict";
      return "fixing the failing CI";
    }
    case "afterMerge":
      return "preparing the Jira update";
    default:
      return "working on it";
  }
}

/** The start of a run's sentence: the after-merge run's card says first that its PR is merged. */
const agentOn = (item: AgentItem): string => (item.scenario === "afterMerge" ? "Merged — the agent" : "The agent");

const JIRA_NEXT = "The Jira changes come to you to apply; nothing in Jira changes on its own.";

export function explainCard(card: StageCard, lane: "mine" | "review", state: AgentState, place: ReadonlyMap<string, number> = new Map()): BoardEntry {
  const { stage, pr } = card;
  const item = stage.item;
  const url = pr?.url ?? item?.url ?? "";
  const res = item ? resultCard(item) : null;
  const summary = res?.summary?.trim() || null;
  const report = item?.output && item.output.trim() !== summary ? item.output : null;
  const read: BoardEntry["read"] = {
    summary,
    findings: res?.findings ?? [],
    plan: item?.plan ?? null,
    asks: res?.asks ?? [],
    error: item?.state === "error" ? (item.error ?? null) : null,
    questions: res?.authorQuestions ?? [],
    report,
    brief: item?.brief?.trim() ? item.brief : null,
  };
  const runId = item?.runId ?? "";
  const prId = card.prId;
  const kind = stage.action?.kind ?? null;
  // Starting a run only works while the agent is on, never on a PR an SDLC run
  // has, and never beside a Claude session of yours on it: the main process
  // refuses that too, since two sessions on one PR answer the same threads twice.
  // Main's list first: the idle reason names the session only where a run was held back.
  const sessionOnIt = Boolean(state.ownSession?.includes(prId)) || isOwnSessionWhy(stage.why);
  // Your PR from a fork: every run on it ends in a push the agent never makes
  // (main refuses the enqueue), so no button may offer one.
  const fork = lane === "mine" && pr?.isCrossRepository === true;
  const canStart = state.enabled && !stage.sdlc && !sessionOnIt && !fork;
  // No checkout of its repository, and the agent may not clone one by itself:
  // every button that starts it asks for that clone too — this repository
  // only. Main's list says so for every column, as things stand now; without
  // it (an older state), the plan's reason in Your turn.
  const repo = pr?.repo ?? item?.repo ?? "";
  const lacksCheckout = state.noCheckout ? state.noCheckout.includes(prId) : isNoCheckoutWhy(stage.why);
  const cloneFirst = canStart && lacksCheckout;
  const cloned = `The agent clones ${repo} into a folder of its own — not your projects; it keeps the clone for its later runs there`;
  const open = (label = lane === "review" ? "Review on GitHub myself" : "Open on GitHub"): BoardChoice => ({ label, does: "Opens the PR in your browser.", url });
  // Beside your own session the way back to it comes first — "carry on there" with no way there was a dead end.
  const toSession: BoardChoice = { label: "Open your Claude session", primary: true, does: "Switches to the Claude session that is working on this PR.", control: "session" };
  const SESSION_NEXT = "Once you archive the session, the agent can take this PR again.";
  let owner: BoardOwner = "done";
  let waitingOn: string | null = null;
  let now = stageLine(stage, pr) || item?.headline || "";
  let ask: string | null = null;
  let choices: BoardChoice[] = [];
  let next = "";
  let progress: BoardEntry["progress"] = null;
  let compact = false;
  let autoAt: string | null = null;
  let feedback: BoardEntry["feedback"] = null;

  if (stage.column === "agent") {
    owner = "agent";
    if (stage.sdlc && !(item && (item.state === "working" || item.state === "queued"))) {
      now = `An SDLC run drives it (${stage.sdlc.key}${stage.sdlc.stage ? ` — ${stage.sdlc.stage}` : ""}): it reviews, fixes and answers on its own.`;
      next = "It comes to you once it is ready to merge.";
    } else if (stage.why?.startsWith(SETTLING_WHY) && !(item && (item.state === "working" || item.state === "queued"))) {
      // Waiting for the PR to settle: the agent starts the review by itself —
      // a time and a way to skip the wait, nothing asked of you.
      const settlesAt = state.settling?.[prId];
      const again = pr ? pr.viewerHasReviewed || pr.myReReviewDue : false;
      const at = settlesAt ? new Date(settlesAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : null;
      autoAt = settlesAt ?? null;
      now = `The agent ${again ? "re-reviews" : "reviews"} it by itself${at ? ` at ${at}` : ""}, once the PR has been quiet for a while.`;
      choices = !canStart
        ? []
        : cloneFirst
          ? [{ label: "Clone and review now", does: `${cloned} — then reviews it now; its draft comes to Your turn. Nothing is posted until you send it.`, act: { type: "enqueue", prId, clone: true } }]
          : [{ label: "Review now", does: `The agent starts now${at ? ` instead of at ${at}` : ""}; its draft comes to Your turn. Nothing is posted until you send it.`, act: { type: "enqueue", prId } }];
      next = "Its draft comes to Your turn. Nothing is posted on GitHub until you send it.";
    } else if (item?.state === "queued") {
      const n = place.get(item.runId) ?? 0;
      // Off or paused the line doesn't move: "next" would promise a start that never comes.
      const when = !state.enabled
        ? "once you switch it on — it is off now"
        : state.paused
          ? "once you resume it — it is paused now"
          : n === 1
            ? "next"
            : n > 1
              ? `after ${plural(n - 1, "other")}`
              : "soon";
      now = `${agentOn(item)} starts ${doing(item)} ${when}.`;
      choices = [
        // While paused, too: this one run only — the agent stays paused, and what the run would send waits for you. Not while it is off: main refuses it.
        ...(state.enabled
          ? [{ label: "Start now", does: state.paused ? "Runs this one now; the agent stays paused and its result waits for you." : "Runs this one now, ahead of the line.", act: { type: "startNow", runId } } as BoardChoice]
          : []),
        { label: "Don't run it", does: "Takes it out of the line; the agent won't take this commit up again by itself.", act: { type: "skip", runId } },
      ];
      next =
        item.scenario === "afterMerge"
          ? JIRA_NEXT
          : lane === "review"
            ? "Its draft comes to Your turn. Nothing is posted until you send it."
            : "Its commits come to Your turn. Nothing is pushed until you push them.";
    } else if (item) {
      now = `${agentOn(item)} is ${doing(item)}.`;
      const r = runFor(state, item.runId);
      if (r) {
        const steps = r.progress.steps;
        progress = { step: currentStep(r.progress)?.subject ?? item.headline, done: steps.filter((s) => s.status === "completed").length, total: steps.length, activity: r.progress.activity ?? null };
        if (r.paused) now = `${agentOn(item)} paused while ${doing(item)}.`;
      }
      choices = [{ label: "Stop", does: "Stops the run; what it found so far stays as a note on the card.", act: { type: "stop", runId } }];
      next =
        item.scenario === "afterMerge"
          ? JIRA_NEXT
          : lane === "review"
            ? "Its draft comes to Your turn. Nothing is posted on GitHub until you send it."
            : "Its commits come to Your turn. Nothing is pushed to your branch until you push them.";
    }
  } else if (stage.column === "waiting") {
    owner = "others";
    if (lane === "mine") {
      const pending = pr?.reviewers.filter((r) => r.reviewState === "pending" || r.reviewState === "changes_requested").map((r) => r.login) ?? [];
      const changes = pr?.reviewers.filter((r) => r.reviewState === "changes_requested").map((r) => r.login) ?? [];
      const approved = pr?.reviewers.filter((r) => r.reviewState === "approved").map((r) => r.login) ?? [];
      // Approved, nobody left to answer, and still not mergeable: what holds it, by name.
      const hold = pr ? approvedHold(pr) : null;
      waitingOn = pr?.blockedByStack ? "The PR below it" : pending.length > 0 ? pending.join(", ") : hold ? hold.who : "Reviewers";
      now = pr?.blockedByStack
        ? "It waits for the PR below it in the stack to merge first."
        : changes.length > 0
          ? `${changes.join(", ")} asked for changes.`
          : pending.length > 0
            ? `${approved.length > 0 ? `${approved.join(", ")} approved; waiting` : "Waiting"} for ${pending.join(", ")} to review.`
            : hold
              ? `${approved.length > 0 ? `${approved.join(", ")} approved` : "Approved"} — ${hold.text}.`
              : "Waiting for reviewers.";
      next = hold
        ? "Once that clears, Merge comes to Your turn."
        : "Once they approve and CI is green, Merge comes to Your turn. If they comment, the agent answers what it can and asks you the rest.";
      if (canStart) {
        choices = [
          cloneFirst
            ? { label: "Clone and self-review", does: `${cloned} — then reviews it again now, before the reviewers do; its fixes come to you to push.`, act: { type: "enqueue", prId, clone: true } }
            : { label: "Self-review again", does: "The agent reviews it again now, before the reviewers do; its fixes come to you to push.", act: { type: "enqueue", prId } },
        ];
      }
    } else {
      waitingOn = "The author";
      const verdict = pr?.viewerApproved ? "You approved it" : pr?.viewerHasReviewed ? "You asked for changes" : pr?.roles.includes("reviewed") ? "You commented" : "It waits for its author";
      now = `${verdict}${pr && pr.unresolvedThreads > 0 ? ` · ${plural(pr.unresolvedThreads, "thread")} open` : ""} — the author's turn.`;
      next = "When the author pushes or answers you, the agent re-reviews it by itself and brings you the result.";
      if (canStart) {
        choices = [
          cloneFirst
            ? { label: "Clone and re-review", does: `${cloned} — then looks at it again right away instead of waiting for the author.`, act: { type: "enqueue", prId, clone: true } }
            : { label: "Re-review now", does: "The agent looks at it again right away instead of waiting for the author.", act: { type: "enqueue", prId } },
        ];
      }
    }
  } else if (stage.column === "done") {
    owner = "done";
    if (kind === "updateJira" && item) {
      now = "Merged — the agent prepared the Jira update.";
      ask = null;
      choices = [{ label: "Update Jira…", does: "Opens the dry run's session in Claude; it asks before every change.", act: { type: "continue", runId } }];
      next = "Nothing in Jira changes until you say so in the session.";
    } else if (stage.askedAgain) {
      now = "Your review was asked for again — but your approval still stands on this exact commit.";
      choices = [{ label: "Approve again", does: "Answers the request with your approval on the same commit: one line, signed by the agent.", act: { type: "approveAgain", prId } }];
      next = "Nothing waits on you. Approve again only clears the request on GitHub.";
    } else {
      now = lane === "review" && pr?.viewerApproved ? "You approved it." : lane === "mine" && !pr ? "Merged." : (item?.headline ?? "Done.");
      next = "Nothing more to do.";
    }
  } else {
    owner = "you";
    const plan = read.plan;
    /**
     * A drive's result from before the app restarted (`needsRerun`) that is
     * still a card of yours: commits in its worktree the app couldn't read
     * (a push card), or replies with a worktree it couldn't read again (a
     * send card). A restarted run with questions or plain commits is stale
     * (`staleRun`) and never reaches here.
     */
    const rerunCard = (it: AgentItem) => {
      const lw = it.localWork && !it.localWork.kept && it.localWork.ahead !== 0 ? it.localWork : null;
      if (lw) {
        // Work the app couldn't read sits in the worktree: never "nothing to push", never a Run again that drops it unsaid.
        const many = lw.ahead === null ? "commits" : plural(lw.ahead, "commit");
        now = `Your session left ${many} in ${lw.worktree} that the app couldn't read (${lw.reason}). They are not on the PR, and its replies may cite them.`;
        ask = "Push them from the session, then come back — the card reads them again.";
        choices = [
          ...(it.sessionId ? [{ label: "Open in Claude", primary: true, does: "Opens the session in that worktree; push from there. What it ends with comes back to this card.", act: { type: "continue", runId } } as BoardChoice] : []),
          { label: "Run again", does: `Starts over from the PR's head without the ${many} — the worktree stays with them.`, act: { type: "retry", runId } },
          { label: "Discard", does: "Closes the card; the worktree stays with the commits, and a ref keeps them.", act: { type: "skip", runId } },
        ];
        next = "Once they are on the PR, the replies can go out.";
        return;
      }
      const n = it.drive?.commits.length ?? 0;
      now = `The app restarted after this run, so it can't push ${n > 0 ? `its ${plural(n, "commit")}` : "anything"} or go on with your answer any more.`;
      ask = "Run it again — the new run redoes the work and asks you again if it still needs to.";
      choices = [
        { label: "Run again", primary: true, does: "Starts it over with a fresh session on the PR as it is now; its commits and questions come back here.", act: { type: "retry", runId } },
        ...(it.sessionId && it.worktree ? [{ label: "Open in Claude", does: "Opens the old session in Claude — its commits and pushes are then yours to make.", act: { type: "continue", runId } } as BoardChoice] : []),
        { label: "Discard", does: "Drops it; the agent leaves this commit to you.", act: { type: "skip", runId } },
      ];
      next = "A new run starts; its result comes back here.";
    };
    switch (kind) {
      case "send": {
        if (item?.scenario === "drive" && item.needsRerun && item.localWork) {
          rerunCard(item);
          break;
        }
        if (item?.scenario === "drive") {
          // Your own PR, nothing to push: only its answers to the reviewers wait to go out.
          const replies = plan?.replies.length ?? 0;
          now = `The agent answered the reviewers without changing the code: ${plural(replies, "reply", "replies")}, nothing to push.`;
          ask = "Read the replies, then send them — or discard them.";
          choices = [
            {
              label: stage.action?.label ?? "Send",
              primary: true,
              does: `Posts ${replies === 1 ? "the reply" : "the replies"} in the reviewers' threads under your name, signed by the agent. Nothing is pushed.`,
              act: { type: "publish", runId },
            },
            ...(item.sessionId && item.worktree ? [{ label: "Open in Claude", does: "Opens the session in Claude to change them; what it ends with comes back to this card.", act: { type: "continue", runId } } as BoardChoice] : []),
            { label: "Discard", does: "Drops the replies; the agent leaves this commit to you.", act: { type: "skip", runId } },
          ];
          next = "The reviewers read your answers; when they comment again, the agent picks it up.";
          break;
        }
        const n = plan?.comments.length ?? 0;
        const approve = plan?.event === "APPROVE";
        const replies = plan?.replies.length ?? 0;
        const resolves = plan?.resolves ?? 0;
        const pushedBack = plan?.escalations.length ?? 0;
        if (item?.scenario === "rereview") {
          const did = [resolves > 0 && `would resolve ${plural(resolves, "thread")}`, replies > 0 && `drafted ${plural(replies, "reply", "replies")}`, n > 0 && `added ${plural(n, "comment")}`].filter(Boolean).join(", ");
          // Over the threads only: this commit had its full re-review, so nothing else of it was read again.
          const checked = item.threadsOnly ? "checked the answers in your threads" : "checked the answers";
          now = `The author answered. The agent ${checked}${did ? ` — ${did}` : ""}${approve ? ", and suggests approving now" : ""}.`;
        } else {
          now = approve
            ? "The agent reviewed the latest commit and suggests approving."
            : `The agent drafted a review that ${plan?.event === "REQUEST_CHANGES" ? "requests changes" : "comments"}: ${plural(n, "inline comment")}.`;
        }
        if (pushedBack > 0) now += ` The author pushed back on ${plural(pushedBack, "comment")} — your call below.`;
        const held = plan?.held ?? [];
        // A reply with no author answers a comment mid-thread whose thread GitHub didn't name — maybe yours, so not "a colleague's".
        const handedBack = held.filter((h) => h.kind === "reply" && h.escalated).length;
        const midThread = held.filter((h) => h.kind === "reply" && !h.author && !h.escalated).length;
        const theirs = held.length - midThread - handedBack;
        const where = [
          theirs > 0 && (theirs === 1 ? "in a colleague's thread" : `in ${theirs} colleagues' threads`),
          handedBack > 0 && (handedBack === 1 ? "in a thread it handed back to you" : `in ${handedBack} threads it handed back to you`),
          midThread > 0 && (midThread === 1 ? "to a comment whose thread GitHub didn't name" : `to ${midThread} comments whose threads GitHub didn't name`),
        ].filter(Boolean);
        if (held.length > 0) {
          now += ` It also wrote ${where.join(" and ")}; a review answers only in threads you opened, and not where the author pushed back, so ${held.length === 1 ? "that stays" : "those stay"} out — shown below.`;
        }
        ask = approve ? "Read the summary, then approve — or discard it." : pushedBack > 0 ? "Decide on the pushed-back comments, check the rest, then send." : "Check what goes out, then send — or edit or discard it.";
        choices = [
          {
            label: stage.action?.label ?? "Send",
            primary: true,
            does: `Posts ${approve ? "an approval" : `the review${n > 0 ? ` with ${plural(n, "comment")}` : ""}${replies > 0 ? ` and ${plural(replies, "reply", "replies")}` : ""}`} on GitHub under your name, signed by the agent.`,
            act: { type: "publish", runId },
          },
          ...(item?.sessionId && item.worktree ? [{ label: "Edit in Claude", does: "Opens the session in Claude to change the draft; the new draft comes back here.", act: { type: "continue", runId } } as BoardChoice] : []),
          { label: "Discard", does: "Throws the draft away; the agent leaves this commit to you.", act: { type: "skip", runId } },
        ];
        next = approve
          ? "The author can merge once you approve. If they push again, the agent reviews the new commits."
          : "The author answers; the agent checks the answers and brings you a re-review here.";
        break;
      }
      case "recheck": {
        // The PR has a newer head than the review read: posting it would only be refused.
        const to = pr?.headOid ? ` (now ${pr.headOid.slice(0, 7)})` : "";
        const settlesAt = state.settling?.[prId];
        const at = settlesAt ? new Date(settlesAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : null;
        now = `New commits came after the agent's review${to}, so ${plan?.event === "APPROVE" ? "its approval" : "its draft"} can't go out.${at ? ` The agent checks them by itself at ${at}.` : ""}`;
        ask = canStart
          ? at
            ? "Nothing needed — or re-check it now."
            : "Let the agent check the PR as it is now."
          : sessionOnIt
            ? "Carry on in your Claude session — the agent stays off this PR while it is open."
            : "Review the new commits on GitHub.";
        const discard: BoardChoice = { label: "Discard", does: "Throws the old draft away.", act: { type: "skip", runId } };
        choices = canStart
          ? [
              cloneFirst
                ? { label: "Clone and re-check", primary: true, does: `${cloned} — then reviews the PR's latest commit; the new draft replaces this one.`, act: { type: "enqueue", prId, clone: true } }
                : { label: stage.action?.label ?? "Re-check", primary: true, does: "Reviews the PR's latest commit; the new result replaces this one.", act: { type: "retry", runId } },
              open(),
              discard,
            ]
          : sessionOnIt
            ? [toSession, open(), discard]
            : [{ ...open(), primary: true }, discard];
        next = canStart ? "The new result comes back here." : `The author sees your review on GitHub.${sessionOnIt ? ` ${SESSION_NEXT}` : ""}`;
        break;
      }
      case "draftReview": {
        const lines = pr ? pr.additions + pr.deletions : 0;
        // A brief an older release wrote that no review followed (reviews off, the request gone): the agent writes no briefs now.
        now = `A big PR${lines ? ` (${lines.toLocaleString("en-US")} lines)` : ""} — the agent wrote a brief${read.questions.length > 0 ? ` with ${plural(read.questions.length, "question")} for the author` : ""}; no review followed on its own.`;
        ask = "Read the brief, then let the agent draft the review — or review it yourself.";
        choices = [
          { label: "Draft a review", primary: true, does: "Starts a full review with the review skill's workflow; the draft comes back here for you to send.", act: { type: "reviewAnyway", runId } },
          { label: "I'll review myself", does: "Drops the brief; the agent leaves this commit to you.", act: { type: "skip", runId } },
        ];
        next = "The draft comes back to Your turn. Nothing is posted until you send it.";
        break;
      }
      case "reapprove":
      case "reask": {
        const logins = item?.reapproval?.logins ?? [];
        now =
          kind === "reapprove"
            ? "Only the base branch changed since you approved, and GitHub took your approval away — the PR's own changes are the ones you approved."
            : `Only the base branch changed, and GitHub dismissed the approval${logins.length === 1 ? "" : "s"} of ${logins.join(", ")} — nothing they approved changed.`;
        ask = kind === "reapprove" ? "Give your approval back." : `Ask ${logins.join(", ")} again.`;
        choices = [
          {
            label: stage.action?.label ?? "Re-approve",
            primary: true,
            does: kind === "reapprove" ? "Posts your approval again on the new commit, signed by the agent." : "Requests their review again; GitHub notifies them, nothing is written in the PR.",
            act: { type: "reapprove", runId },
          },
          open(),
          { label: kind === "reapprove" ? "I'll look myself" : "Don't ask", does: "Turns the offer down; the other rules decide this commit.", act: { type: "skip", runId } },
        ];
        next = kind === "reapprove" ? "The PR is approved again; nothing else changes." : "They get a notification; the PR waits for them.";
        break;
      }
      case "merge": {
        const approved = pr?.reviewers.filter((r) => r.reviewState === "approved").map((r) => r.login) ?? [];
        now = `Ready to merge${approved.length > 0 ? ` — approved by ${approved.join(", ")}` : ""}${pr?.ciState === "success" ? ", CI green" : ""}.`;
        // Minor points in an approval hold nothing; they are there to read, not to answer.
        const minor = pr?.reviewNotes ?? [];
        if (minor.length > 0) {
          const n = minor.reduce((sum, f) => sum + f.points.length, 0);
          now += ` ${minor.map((f) => f.login).join(", ")} left ${plural(n, "minor point")} — non-blocking.`;
          read.findings = minor.flatMap((f) => f.points.map((p) => ({ severity: p.severity, text: p.text, where: p.where ?? "" })));
        }
        // GitHub's say-so with no offer of the agent's (merge offers off, or not made yet):
        // there is no run to merge, so the button is GitHub's — a "merge" with no run id is refused.
        if (!item) {
          ask = "Merge it on GitHub.";
          choices = [{ ...open("Merge on GitHub"), primary: true }];
          next = "Once it is merged, the card leaves.";
          break;
        }
        ask = "Merge it.";
        choices = [
          { label: "Merge", primary: true, control: "merge", does: "Merges exactly this commit on GitHub — GitHub refuses it if anyone pushes first.", act: { type: "merge", runId } },
          open(),
        ];
        next = "Then the agent prepares the Jira update for you to apply.";
        break;
      }
      case "push": {
        // After a restart only commits the app couldn't read keep a push card (a stale run is no move of yours).
        if (item?.needsRerun && item.localWork) {
          rerunCard(item);
          break;
        }
        const n = item?.drive?.commits.length ?? 0;
        const reasons = item?.reasons ?? [];
        const what = reasons.includes("self")
          ? "what its self-review found"
          : reasons.includes("ci")
            ? "the failing CI"
            : reasons.includes("conflicts")
              ? "the conflict"
              : isFeedbackOnly(reasons)
                ? "what the approval's feedback asked"
                : "what reviewers asked";
        const replies = plan && !item?.published ? plan.replies.length : 0;
        now = `The agent fixed ${what}: ${plural(n, "commit")}${replies > 0 ? ` and ${plural(replies, "answer")} to reviewers` : ""}, ready.`;
        ask = "Look at the commits, then push them.";
        choices = [
          { label: stage.action?.label ?? "Push", primary: true, does: `Pushes these commits to your branch — a fast-forward, never forced${replies > 0 ? ", then posts the answers and asks the reviewers whose changes are all answered to review again" : ""}. CI runs again.`, act: { type: "push", runId } },
          ...(item?.sessionId && item.worktree ? [{ label: "Open in Claude", does: "Opens the session in Claude to change them; what it ends with comes back to this card.", act: { type: "continue", runId } } as BoardChoice] : []),
          { label: "Discard", does: "Drops the commits; the agent leaves this commit to you.", act: { type: "skip", runId } },
        ];
        next = "CI runs on them. Green and approved, Merge comes to Your turn.";
        break;
      }
      case "decide": {
        const q = read.asks[0];
        now = `The agent needs your decision${read.asks.length > 1 ? ` on ${read.asks.length} questions` : q ? `: ${q.question}` : ""}.`;
        ask = "Answer below — only you can decide this.";
        const n = item?.drive && !item.pushed ? item.drive.commits.length : 0;
        // Nothing to push but answers for the reviewers: they can go out as they are, too.
        const replies = item?.scenario === "drive" && n === 0 && plan && !item.published ? plan.replies.length : 0;
        choices = [
          ...(n > 0 ? [{ label: `Push ${plural(n, "fix", "fixes")} as they are`, does: "Pushes what it has without answering.", act: { type: "push", runId } } as BoardChoice] : []),
          ...(replies > 0
            ? [{ label: `Send ${plural(replies, "reply", "replies")} as ${replies === 1 ? "it is" : "they are"}`, does: "Posts them in the reviewers' threads without answering.", act: { type: "publish", runId } } as BoardChoice]
            : []),
          ...(item?.sessionId && item.worktree ? [{ label: "Open in Claude", does: "Answers it in the session instead; once a turn there ends with a new result, this card shows it — and closes when nothing is left to send or push.", act: { type: "continue", runId } } as BoardChoice] : []),
          { label: "Discard", does: "Drops it; the agent leaves this commit to you.", act: { type: "skip", runId } },
        ];
        next = "The same session goes on with your answer and brings the result back here.";
        break;
      }
      case "fix": {
        // A run the agent planned itself is tried once more on its own (`retryAt`); a second failure is yours.
        // Not one with no checkout: the plan holds that PR back, so the try never comes (an older state may still carry one).
        const retryAt = item?.retryAt && !isNoCheckoutWhy(item.headline) ? new Date(item.retryAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : null;
        now = `The agent couldn't finish: ${lower(item?.headline ?? "it stopped")}${retryAt ? ` — it tries again by itself at ${retryAt}${item?.lightUnread ? ", on Opus" : ""}` : item?.retryOf ? " — the second time in a row" : ""}.`;
        ask = retryAt ? "Nothing needed — or see what went wrong and try again now." : "See what went wrong, then try again — or leave it.";
        const inClaude = stage.action?.label === "Open in Claude";
        // No checkout the agent may make by itself now: trying again asks for the clone. Going by
        // main's list, not the failure's old headline — a checkout set since needs no clone.
        const cloneAgain = !inClaude && canStart && (state.noCheckout ? lacksCheckout : isNoCheckoutWhy(item?.headline));
        // Its reviewers on Sonnet or Haiku left the change unread, or it is that review's try on Opus.
        const offersOpus = Boolean(item?.lightUnread || item?.onOpus) && !cloneAgain;
        const fresh = offersOpus ? "Starts it over with a fresh session, on the models in Settings › Agent." : "Starts it over with a fresh session.";
        choices = [
          cloneAgain
            ? { label: "Clone and try again", primary: true, does: `${cloned} — then starts it over with a fresh session.`, act: { type: "enqueue", prId, clone: true } }
            : { label: stage.action?.label ?? "Try again", primary: true, does: inClaude ? "Opens the session in Claude where it stopped." : fresh, act: inClaude ? { type: "continue", runId } : { type: "retry", runId } },
          ...(inClaude ? [{ label: "Try again", does: fresh, act: { type: "retry", runId } } as BoardChoice] : []),
          ...(offersOpus ? [{ label: "Try again on Opus", does: "Starts it over with a fresh session, its reviewers on Opus: it costs more.", act: { type: "retry", runId, opus: true } } as BoardChoice] : []),
          { label: "Leave it", does: "The agent won't try this commit again.", act: { type: "skip", runId } },
        ];
        next = "A new run starts; its result comes back here.";
        break;
      }
      case "review":
      case "rereview": {
        const again = kind === "rereview";
        const who = again ? (pr?.myReReviewDue ? "The author answered your review" : "Your review was asked for again") : pr?.requestedOfMe ? "Your review is requested" : "Your team's review is requested";
        const letAgent: BoardChoice = cloneFirst
          ? {
              label: again ? "Clone and re-review" : "Clone and review",
              does: `${cloned} — then ${again ? "re-reviews" : "reviews"} it; its draft comes back here. Nothing is posted until you send it.`,
              act: { type: "enqueue", prId, clone: true },
            }
          : { label: again ? "Let the agent re-review" : "Let the agent review", does: "The agent starts now; its draft comes back here. Nothing is posted until you send it.", act: { type: "enqueue", prId } };
        // The review is on GitHub as a comment; the verdict it held back is yours — never another review of the same head.
        const verdict = item?.published && pr?.headOid && keyHead(item.key) === pr.headOid ? heldVerdictOf(item) : null;
        if (item && verdict) {
          compact = true;
          const word = verdict === "APPROVE" ? "approve" : "request changes";
          now = `The agent's review is on GitHub as a comment. It would ${word} — automatic ${verdict === "APPROVE" ? "Approve" : "Request changes"} is off, so the verdict is yours.`;
          ask = null;
          next = "";
          const notNow: BoardChoice = { label: verdict === "APPROVE" ? "Not approving" : "Leave it as a comment", does: "Sets this card aside until something on the PR changes.", act: { type: "notNow", prId } };
          const onGitHub = (label: string): BoardChoice => ({ label, does: "Opens the PR's changes on GitHub, where you submit your review.", url: `${url}/files` });
          choices =
            verdict === "APPROVE" && approvableReview(item, pr)
              ? [
                  { label: "Approve", primary: true, does: "Posts your approval of this commit on GitHub under your name: one line, signed by the agent.", act: { type: "approve", runId } },
                  onGitHub("Open on GitHub"),
                  notNow,
                ]
              : [{ ...onGitHub(verdict === "APPROVE" ? "Approve on GitHub" : "Request changes on GitHub"), primary: true }, notNow];
          break;
        }
        // The agent's review of this very head found nothing blocking and had nothing to post: the approval is one click here, not a trip to GitHub.
        if (item && approvableReview(item, pr)) {
          const left = read.findings.length;
          now = `${who} — the agent ${again ? "re-reviewed" : "reviewed"} this commit and found nothing blocking${left > 0 ? ` (${plural(left, "point")} below)` : ""}; it had nothing to post.`;
          ask = "Read what it found, then approve — or look yourself.";
          choices = [
            { label: "Approve", primary: true, does: "Posts your approval of this commit on GitHub under your name: one line, signed by the agent.", act: { type: "approve", runId } },
            ...(sessionOnIt ? [{ ...toSession, primary: false }] : []),
            // A run that would clone first says so, as everywhere else.
            ...(canStart ? [cloneFirst ? letAgent : { ...letAgent, label: again ? "Re-review again" : "Review again" }] : []),
            open(),
          ];
          next = "The author can merge once the other reviewers and CI allow it. If they push again, the agent reviews the new commits.";
          break;
        }
        const why = stage.why ? ` — the agent didn't ${again ? "re-review" : "review"} it: ${lower(stage.why)}` : "";
        now = `${who}${why}.`;
        ask = canStart
          ? cloneFirst
            ? `Let the agent clone ${repo} and ${again ? "re-review" : "review"} it — or do it yourself.`
            : `Let the agent ${again ? "re-review" : "review"} it — or do it yourself.`
          : sessionOnIt ? "Carry on in your Claude session — the agent stays off this PR while it is open." : "Review it on GitHub.";
        choices = canStart ? [{ ...letAgent, primary: true }, open()] : sessionOnIt ? [toSession, open()] : [{ ...open(), primary: true }];
        next = canStart ? "The draft comes back to Your turn." : `The author sees your review on GitHub.${sessionOnIt ? ` ${SESSION_NEXT}` : ""}`;
        break;
      }
      case "fixYourself": {
        const why = stage.why ? ` The agent: ${lower(stage.why)}.` : "";
        now = `${now}.${why}`;
        ask = canStart
          ? cloneFirst
            ? `Let the agent clone ${repo} and fix it — or fix it yourself.`
            : "Let the agent fix it — or fix it yourself."
          : sessionOnIt
            ? "Carry on in your Claude session — the agent stays off this PR while it is open."
            : fork
              ? "Fix it in your clone and push to your fork — or reopen the PR from a branch of this repository, and the agent can take it."
              : "Fix it on GitHub or in your clone.";
        choices = canStart
          ? [
              cloneFirst
                ? { label: "Clone and fix", primary: true, does: `${cloned} — then fixes it in a separate checkout; you see the commits before anything is pushed.`, act: { type: "enqueue", prId, clone: true } }
                : { label: "Let the agent fix it", primary: true, does: "The agent fixes it in a separate checkout; you see the commits before anything is pushed.", act: { type: "enqueue", prId } },
              open(),
            ]
          : sessionOnIt
            ? [toSession, open()]
            : [{ ...open(), primary: true }];
        next = canStart ? "Its commits come back to Your turn to push." : `CI runs again on your push.${sessionOnIt ? ` ${SESSION_NEXT}` : ""}`;
        break;
      }
      case "askReview": {
        const who = pr ? reviewersToAskAgain(pr).join(", ") : "the reviewer";
        now = `There are new commits or replies of yours since ${who} asked for changes, but no new review is requested.`;
        ask = `Ask ${who} to review again.`;
        choices = [
          ...(sessionOnIt ? [toSession] : []),
          { label: stage.action?.label ?? "Ask for review again", primary: !sessionOnIt, does: `Requests a review from ${who} on GitHub. Nothing is written in the PR.`, act: { type: "askReview", prId } },
          ...(canStart
            ? [
                cloneFirst
                  ? ({ label: "Clone and check again", does: `${cloned} — then goes over the PR once more; you see any commits before they are pushed.`, act: { type: "enqueue", prId, clone: true } } as BoardChoice)
                  : ({ label: "Let the agent check again", does: "The agent goes over the PR once more in a separate checkout; you see any commits before they are pushed.", act: { type: "enqueue", prId } } as BoardChoice),
              ]
            : []),
          open(),
        ];
        next = `It waits for ${who}, not for you.`;
        break;
      }
      case "feedback": {
        // GitHub calls it approved; the text of the approval says more, and the
        // dashboard holds Merge until you say you read it (👀 on the review).
        const fb = pr?.reviewFeedback ?? [];
        const who = pr ? feedbackFrom(pr) : [];
        const points = fb.flatMap((f) => f.points);
        now = `${who.length > 0 ? who.join(", ") : "A reviewer"} approved with feedback in the approval's text${points.length > 0 ? ` (${plural(points.length, "point")})` : ""}. Merge waits until you mark it read.`;
        // The agent checked it on your ask and changed nothing: what it found is the card's answer.
        let checked: string | null = null;
        if (item?.scenario === "drive" && item.reasons?.includes("feedback") && item.state === "needsYou" && !(item.drive?.commits.length)) {
          checked = `The agent checked it and changed nothing${summary ? `: ${lower(summary)}` : "."}`;
          now += ` ${checked}`;
        }
        feedback = {
          notes: fb.map((f) => ({ login: f.login, excerpt: f.excerpt, points: f.points.map((p) => ({ severity: p.severity, text: p.text, where: p.where ?? "" })), url: f.url })),
          checked,
        };
        read.summary = fb.map((f) => (fb.length > 1 ? `${f.login}: ${f.excerpt}` : f.excerpt)).filter(Boolean).join("\n\n") || null;
        read.findings = points.map((p) => ({ severity: p.severity, text: p.text, where: p.where ?? "" }));
        ask = canStart
          ? "Read it, then mark it read — or let the agent check each point first."
          : sessionOnIt
            ? "Carry on in your Claude session — then mark it read; the agent stays off this PR while it is open."
            : "Read it, then mark it read.";
        const reviewUrl = fb.find((f) => f.url)?.url ?? url;
        // Always Shadow (main): what the agent makes of a reviewer's text waits for your Push.
        const letAgent: BoardChoice = cloneFirst
          ? { label: "Clone and address it", does: `${cloned} — then checks each point against the code and fixes the ones that hold; you see the commits before anything is pushed.`, act: { type: "enqueue", prId, clone: true, feedback: true } }
          : { label: "Let the agent address it", does: "The agent checks each point against the code and fixes the ones that hold, in a separate checkout; you see the commits before anything is pushed.", act: { type: "enqueue", prId, feedback: true } };
        // Beside your session (often the one addressing it) the way back to it comes first.
        choices = [
          ...(sessionOnIt ? [toSession] : []),
          {
            label: stage.action?.label ?? "Mark as read 👀",
            primary: !sessionOnIt,
            does: `Puts 👀 on ${fb.length === 1 ? "the approval" : "each approval"} on GitHub under your name — the sign you read it. Nothing else is written, and no code changes.`,
            act: { type: "markFeedbackRead", prId },
          },
          ...(canStart ? [letAgent] : []),
          { label: "Read on GitHub", does: "Opens the approval in your browser.", url: reviewUrl },
        ];
        next = `Marked read, it goes to Merge once CI and the other reviewers allow it.${canStart ? " If the agent addresses it, its commits come back here to push first." : ""}`;
        break;
      }
      case "draft":
        now = "It's a draft.";
        ask = "Mark it ready for review on GitHub when it is.";
        choices = [{ ...open(), primary: true }];
        next = "Once it's ready, the agent self-reviews it before reviewers look.";
        break;
      default:
        ask = "Open it on GitHub.";
        choices = [{ ...open(), primary: true }];
        next = "";
    }
  }

  // A run whose result can't be acted on any more: GitHub placed the card; the run is told as out of date, with Discard.
  if (stage.stale && item) {
    now = `${now ? `${now.replace(/\.$/, "")}. ` : ""}The agent's earlier run is out of date: ${lower(stage.note ?? "")}.`;
    const first = !choices.some((c) => c.primary);
    choices = [
      ...choices,
      {
        label: "Discard",
        primary: first,
        does: "Closes the out-of-date run. Its worktree stays while it holds commits that are not on the PR, and a ref keeps them.",
        act: { type: "skip", runId },
      },
      ...(item.sessionId && item.worktree ? [{ label: "Open in Claude", does: "Opens the old session in Claude — anything from it is then yours to push or post.", act: { type: "continue", runId } } as BoardChoice] : []),
    ];
    if (first && !ask) ask = "Nothing to do on its result — discard it.";
  }

  return {
    prId,
    card,
    pr,
    item,
    stage,
    lane,
    laneLabel: lane === "mine" ? "Your PR" : "You review",
    owner,
    waitingOn,
    number: pr?.number ?? item?.prNumber ?? 0,
    repo: pr?.repo ?? item?.repo ?? "",
    title: pr?.title ?? item?.title ?? "",
    url,
    since: stage.since,
    now,
    ask,
    read,
    choices,
    next,
    progress,
    place: item && item.state === "queued" ? (place.get(item.runId) ?? 0) : 0,
    compact,
    autoAt,
    ...(owner === "you" && sessionOnIt && choices[0]?.control === "session" ? { heldBySession: stageLine(stage, pr).replace(/[.!?…:;,\s]+$/, "") || "Your PR" } : {}),
    feedback,
  };
}
