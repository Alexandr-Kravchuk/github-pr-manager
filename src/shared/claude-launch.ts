import { DEFAULT_AGENT_PROMPTS } from "./agent-defaults";
import { gitBashPath } from "./agent-publish";
import { isReviewDue, prSignal } from "./pr-filter";
import type { ClaudeSettings, PullRequest, ReviewPublicationConsent } from "./types";

// "Start a Claude session on this PR": which prompt the session opens with, and
// the shell text that starts it. Node-free like `pr-filter.ts`, because the
// renderer value-imports `pickClaudeLaunch` to say on the button's tooltip what
// a click will do. Finding the checkout and opening the terminal need the
// filesystem and live in `main/claude-launch.ts`.

/**
 * What a session is started for, picked from the PR's state:
 *  - `drive` — your PR is blocked (failing CI, conflict, behind base, open
 *    threads, an unanswered change request) — the same test as the red accent;
 *  - `review` — your review is due (requested, returned to you, re-review);
 *  - `close` — your PR is ready to merge (`canBeMerged`);
 *  - `open` — anything else: the session gets only the link.
 * `codexReview` starts the Codex CLI (not Claude) on the PR for a second-opinion review; like
 * `explain` it is only in the button's menu.
 * `explain` is never picked from the state — it is only in the button's menu:
 * a plain-language explanation of the PR, shown in the session, no letter.
 * `explainVisual` is the same explanation drawn as a picture by the
 * visual-explainer skill. The skill draws through the Codex CLI, so it is
 * offered only while `codex` is installed (`needsCodex`). It stays apart from
 * `explain`, which keeps working without Codex and stays quick.
 */
export type ClaudeLaunchKind = "drive" | "review" | "codexReview" | "close" | "explain" | "explainVisual" | "open";

/** Every kind, in the order the button's menu lists them. */
export const CLAUDE_LAUNCH_KINDS: readonly ClaudeLaunchKind[] = [
  "drive",
  "review",
  "codexReview",
  "close",
  "explain",
  "explainVisual",
  "open",
];

/** The kinds that need the Codex CLI: its review, and the picture visual-explainer draws through it. */
export function needsCodex(kind: ClaudeLaunchKind): boolean {
  return kind === "codexReview" || kind === "explainVisual";
}

/**
 * The kinds the menu offers for this PR. Closing means merging, which is the
 * author's call, so `close` is offered on your own PRs only — main refuses it
 * on any other PR too.
 */
export function claudeKindsFor(pr: Pick<PullRequest, "roles">): ClaudeLaunchKind[] {
  return CLAUDE_LAUNCH_KINDS.filter((k) => k !== "close" || pr.roles.includes("author"));
}

/** One item of the button's menu: what it starts, and whether in a terminal although Settings pick Claude Desktop. */
export interface ClaudeMenuItem {
  kind: ClaudeLaunchKind;
  inTerminal: boolean;
}

/**
 * The button's menu for this PR: every kind `claudeKindsFor` offers, plus a
 * second review row "in terminal" right after each review row while Settings
 * open sessions in the desktop app (`desktop`): Claude Desktop for Claude, the
 * Codex app for Codex. With a terminal chosen, the review row already opens
 * one, so the extra item would repeat it. "Review" with Codex and "Explain
 * visually" are left out when the `codex` CLI is not installed (`codex`),
 * rather than failing in a terminal window.
 */
export function claudeMenuItems(pr: Pick<PullRequest, "roles">, desktop: boolean, codex = false): ClaudeMenuItem[] {
  return claudeKindsFor(pr)
    .filter((kind) => !needsCodex(kind) || codex)
    .flatMap((kind): ClaudeMenuItem[] =>
    isReviewKind(kind) && desktop
      ? [
          { kind, inTerminal: false },
          { kind, inTerminal: true },
        ]
      : [{ kind, inTerminal: false }],
  );
}

/** The review items of the menu share one visual group: one colour, one divider, a target on each row. */
export function isReviewKind(kind: ClaudeLaunchKind): boolean {
  return kind === "review" || kind === "codexReview";
}

/**
 * Which tool a menu item starts and where. The row reads "Review with <name>" and
 * `place` is a muted hint beside it, so the review rows differ in their main text. Only the review items have one: null for the others.
 * `desktop` is Settings' choice of Claude Desktop.
 */
export function claudeMenuTarget(
  item: ClaudeMenuItem,
  desktop: boolean,
): { tool: "claude" | "codex"; name: "Claude" | "Codex"; place: "Desktop" | "app" | "terminal" } | null {
  if (!isReviewKind(item.kind)) return null;
  const terminal = item.inTerminal || !desktop;
  if (item.kind === "codexReview") return { tool: "codex", name: "Codex", place: terminal ? "terminal" : "app" };
  return { tool: "claude", name: "Claude", place: terminal ? "terminal" : "Desktop" };
}

/**
 * What a group heading's Claude button starts for a Jira key:
 *  - `explain` — "Explain all": one session that explains the group's open PRs
 *    together, shown in the session;
 *  - `review` — "Review all": a parent session that starts one nested Claude
 *    Desktop session per PR awaiting your review and sums their reports up.
 *    Nesting is something only a Desktop session can do (its `start_session`
 *    tool) — a `claude://` link starts a top-level session — so it is offered
 *    only while Settings → Claude opens sessions in Claude Desktop.
 */
export type GroupLaunchKind = "explain" | "review";

/** Codex group launches are outside the Claude session scanner. */
export type GroupLaunchAction = GroupLaunchKind | "codexReview";

export const GROUP_LAUNCH_KINDS: readonly GroupLaunchAction[] = ["explain", "review", "codexReview"];

/** A prompt template's key: one per PR launch kind, plus one per group launch kind. */
export type ClaudePromptKey = ClaudeLaunchKind | "explainGroup" | "reviewGroup";

/** The template a group launch kind fills in. */
export const GROUP_PROMPT_KEY: Record<GroupLaunchKind, "explainGroup" | "reviewGroup"> = {
  explain: "explainGroup",
  review: "reviewGroup",
};

const NO_REVIEW_PUBLICATION: ReviewPublicationConsent = {
  autoApproveReviews: false,
  autoRequestChangesReviews: false,
  autoCommentReviews: false,
};

/**
 * The publication permission a launch may carry for these PRs: none when any
 * of them is a draft or your own, whatever the switches say — one rule for a
 * single launch and for Review all, so the prompt's "skip your own PRs" is not
 * the only barrier.
 */
export function reviewConsentFor(
  prs: readonly Pick<PullRequest, "isDraft" | "roles">[],
  consent: ReviewPublicationConsent,
): ReviewPublicationConsent {
  const eligible = prs.every((pr) => !pr.isDraft && !pr.roles.includes("author"));
  return eligible
    ? {
        autoApproveReviews: consent.autoApproveReviews,
        autoRequestChangesReviews: consent.autoRequestChangesReviews,
        autoCommentReviews: consent.autoCommentReviews,
      }
    : NO_REVIEW_PUBLICATION;
}

/**
 * The review workflow posts its own verdict — an APPROVE even over a
 * low-confidence Major ("approve (minor issues)") — unless it runs dry, so the
 * session reviews dry and posts the verdict itself, by the rules that follow.
 * Spelled as two steps: "dryRun, posts nothing" next to rules on what to post
 * read as a contradiction to people and models alike.
 *
 * Step 1 depends on the PR. A dry run on a PR you already reviewed is the
 * workflow's lenient re-review — your old threads and a Blocker hunt in the
 * changes since — which the rules below never let approve: on clio-knowledge
 * #388 a whole round went by with nothing it could publish. There the session
 * runs a chat review instead (`{ pr, strictApprove: true }`, no dryRun, no
 * publish): the workflow reads the whole diff from scratch and also posts
 * nothing itself. Worded without braces: a launch prompt crosses cmd.exe and
 * the tests hold it to no unfilled placeholder.
 *
 * The chat step names the two arguments it passes and never the ones it
 * leaves out. The workflow relays this prompt to each of its agents as the
 * user's own word, which wins over the agent's task, while its preflight
 * request for a chat review carries dryRun: true internally. A step that said
 * "neither dryRun nor publish" made the preflight agent refuse that request
 * (package-store#1, 2026-12-09).
 */
const REVIEW_STEP_DRY_RUN =
  "Step 1, the review: run the review workflow with dryRun: true. The workflow only computes the review and posts nothing " +
  "on its own — no review, no comment, no status comment.";

const REVIEW_STEP_CHAT =
  "Step 1, the review: I already reviewed this PR, so run the review workflow as a chat review with exactly two " +
  "arguments, pr and strictApprove: true. The chat review reads the whole diff from scratch and posts nothing on its " +
  "own — no review, no comment, no status comment.";

const REVIEW_STEP_PUBLISH =
  "Step 2, the publication: what goes to the PR after that is your own decision, made by the rules in this prompt.";

type ReviewedPr = Partial<Pick<PullRequest, "roles" | "viewerHasReviewed">>;

/**
 * Whether you already submitted a review on the PR — any review, a plain
 * Comment included, since the workflow's re-review starts on any of them:
 * `viewerHasReviewed` sees only approvals and change requests, the `reviewed`
 * role (GitHub's `reviewed-by:@me`) sees a Comment too.
 */
export function hasMyReview(pr: ReviewedPr): boolean {
  return pr.viewerHasReviewed === true || (pr.roles ?? []).includes("reviewed");
}

/** The review step for this PR: a full chat review once you reviewed it, a dry run before. */
export function reviewStepFor(pr: ReviewedPr): string {
  return hasMyReview(pr) ? REVIEW_STEP_CHAT : REVIEW_STEP_DRY_RUN;
}

const VERIFY_REVIEW_HEAD =
  "Record the head SHA you review and fetch the current head again before reporting or publishing. ";

const RECHECK_REVIEW_HEAD = VERIFY_REVIEW_HEAD +
  "If the head changed, review the new head and recheck it. If you cannot verify a review of the current head, stop and report that in chat.";

const STOP_ON_MOVED_REVIEW_HEAD = VERIFY_REVIEW_HEAD +
  "If the head changed or cannot be verified, skip publication and report the reason to the parent session.";

const CODEX_READ_ONLY_REVIEW =
  "Use the installed creatio-code-review skill for Codex to review the PR without writing to GitHub. " +
  "Do not invoke the Claude Code Workflow or post a review, comment, or status comment during the review.";

/** Whether any publication switch lets a launched review post its verdict. */
export function publishesReviews(consent: ReviewPublicationConsent): boolean {
  return consent.autoApproveReviews || consent.autoRequestChangesReviews || consent.autoCommentReviews;
}

/** The global Bash rule is for review sessions launched through Claude. */
export function canInstallPublishAllowRule(claude: ClaudeSettings): boolean {
  return claude.enabled && publishesReviews(claude);
}

/**
 * The review events a launch's switches allow the session to post — and so
 * the only ones the publish wrapper takes for its PRs. A COMMENT needs the
 * inline-comments switch: without it other verdicts stay in chat.
 */
export function consentedEvents(consent: ReviewPublicationConsent): Array<"APPROVE" | "REQUEST_CHANGES" | "COMMENT"> {
  return [
    ...(consent.autoApproveReviews ? (["APPROVE"] as const) : []),
    ...(consent.autoRequestChangesReviews ? (["REQUEST_CHANGES"] as const) : []),
    ...(consent.autoCommentReviews ? (["COMMENT"] as const) : []),
  ];
}

/**
 * The one allow rule a launched review session needs for PR Dashboard's
 * publish wrapper (`main/review-publish.ts`): its absolute Git Bash path, any
 * arguments. A terminal launch passes it with `--allowedTools`; Claude Desktop
 * takes no permissions from a link, so the app writes it into the user's
 * Claude Code settings (`main/claude-allow-rule.ts`) and Settings shows it.
 */
export function publishAllowRule(wrapperPath: string): string {
  return `Bash(${gitBashPath(wrapperPath)} *)`;
}

/**
 * How the session submits an authorized review: through the wrapper, never a
 * raw `gh api` call — Claude Code's auto mode refused that call on
 * clio-knowledge#388 with no reason, and no allow rule can pin it down.
 * Placeholders in capitals, not `<…>`: a Windows terminal launch refuses a
 * prompt with `<` or `>` (cmd.exe would read them as redirections).
 */
function publishThroughWrapper(wrapperPath: string): string {
  return (
    "Submit the review only through PR Dashboard's publish wrapper, never a raw gh api call, which Claude Code's auto mode refuses. " +
    "Two steps: first write the review as JSON — event, body, commit_id and any comments — with the Write tool to a file in your " +
    "scratchpad folder; then run " +
    `${gitBashPath(wrapperPath)} review OWNER/REPO NUMBER FILE, with FILE the absolute path of that file, ` +
    "as the only command of that Bash call: no cd before it, no inline python or node script, no other command chained or piped to it, " +
    "since its allow rule matches the wrapper alone. " +
    "It posts to the PR's host and prints GitHub's answer. If Claude Code refuses to run the wrapper, do not post another way: " +
    "report the verdict in chat and say that PR Dashboard Settings, Claude, show the allow rule to add. "
  );
}

/** Explicit publication permission from saved user settings, shared by both launchers. */
function reviewPublicationInstruction(
  consent: ReviewPublicationConsent,
  reviewInstruction: string,
  headInstruction = RECHECK_REVIEW_HEAD,
  wrapperPath: string | null = null,
): string {
  const allowed: string[] = [];
  if (consent.autoApproveReviews) allowed.push("APPROVE for an eligible approve verdict");
  if (consent.autoRequestChangesReviews) allowed.push("REQUEST_CHANGES for a request-changes verdict");
  if (consent.autoCommentReviews) allowed.push("COMMENT with inline findings for other verdicts");
  const review = reviewInstruction + " " + headInstruction;
  if (allowed.length === 0) {
    return review + " Report in chat. The user has disabled automatic GitHub review publication. " +
      "Wait for explicit permission in this session before posting.";
  }
  return "The user authorized automatic publication in PR Dashboard Settings: " + allowed.join("; ") + ". " + review +
    " Decide the verdict yourself, even if the review suggests approve (minor issues). " +
    "Follow explicit chat-only instructions, review policy and tool permissions. " +
    (consent.autoApproveReviews
      ? "An approve verdict is eligible only with no Blocker and no Major of any confidence. " +
        "A re-review that only rechecks earlier threads and hunts Blockers in the changes since the last review " +
        "(the Claude workflow reports it as reviewMode lenient) is not an eligible approve verdict, " +
        "even with no findings: name that in the report and offer a full review. "
      : "") +
    (consent.autoRequestChangesReviews
      ? "A request-changes verdict needs a Blocker or a high-confidence Major. A low-confidence Major counts only once it is checked " +
        "against the code, on a stand or by a test. If another finding justifies REQUEST_CHANGES, leave unchecked low-confidence Majors " +
        "out of the published review and ask about them as questions in chat. "
      : "") +
    (consent.autoApproveReviews || consent.autoRequestChangesReviews
      ? "Treat pending, missing, or unverified Copilot Code Review as a PR readiness note. " +
        "It does not block an otherwise eligible, authorized APPROVE or REQUEST_CHANGES. "
      : "") +
    "If the verdict is an authorized, eligible APPROVE or REQUEST_CHANGES, submit one formal review with that event. " +
    (consent.autoCommentReviews
      ? "Otherwise publish one COMMENT review with a non-empty verdict summary. Put each Blocker and Major on its line as an inline comment, " +
        "and ask each unchecked low-confidence Major as a question. "
      : "Keep other verdicts in chat. ") +
    "Skip your own PRs, drafts and duplicate reviews on the same head. " +
    "Bind the GitHub review to the verified head SHA with commit_id. Publish only after verifying that this SHA is still current. " +
    (wrapperPath ? publishThroughWrapper(wrapperPath) : "") +
    "Link the submitted review in chat.";
}

/** Group subagents share the single-review publication rules and report a moved head to the parent. */
export function codexGroupReviewInstructions(consent: ReviewPublicationConsent): string {
  return reviewPublicationInstruction(consent, CODEX_READ_ONLY_REVIEW, STOP_ON_MOVED_REVIEW_HEAD);
}

/**
 * `{url}` is replaced with the PR's URL. The group templates take `{key}` (the
 * group's Jira key), `{count}` and `{urls}` (the links, space-separated);
 * `reviewGroup` also takes `{prompts}` — each PR's own "Your review is due"
 * prompt, numbered, for the sessions it starts, behind the folder of that PR's
 * own checkout when it differs from the parent's (`in <folder>:`) — and
 * `{permission}`, the user's publication instruction.
 */
export const DEFAULT_CLAUDE_PROMPTS: Record<ClaudePromptKey, string> = {
  drive: "/drive-pr-green {url}",
  review: "/creatio-code-review {url}",
  codexReview: "Use the creatio-code-review skill to review the pull request {url}. Report the findings here.",
  close: "/drive-pr-close {url}",
  explain: "/usercustom-dev:pr-first-look {url} — show the explanation here in the session; do not send a letter",
  explainVisual:
    "/usercustom-dev:pr-first-look {url} — show the explanation here in the session; do not send a letter. " +
    "Then draw that explanation with /usercustom-dev:visual-explainer --style diagram, the explanation as its content, " +
    "save the image in my Downloads folder and give me its path.",
  open: "{url}",
  explainGroup:
    "Explain together the {count} open pull requests of {key}, so I get the big picture without reading each one: {urls} — " +
    "read the Jira issue {key}, then each PR (one subagent per PR, so the diffs stay out of this context), and give: " +
    "the goal they serve together, how the changes fit into one design, the order to read them in (a stack bottom-up), " +
    "where they overlap or repeat each other, and which one to review first. " +
    "Show the result here in the session; do not send a letter and post nothing on the PRs.",
  reviewGroup:
    "Review the {count} pull requests of {key} that wait for my review. Do not review them here: start one session per PR " +
    "with the start_session tool (initiation user_asked, context fresh, use_worktree false), so each review runs in its own " +
    "session nested under this one. A prompt that starts with a folder (in, the folder, a colon) is that PR's own repository: start its " +
    "session there through start_session's cwd, so it reads that repository's rules and code; the others run in this folder. " +
    "Give each session its prompt word for word and append the following authorization statement verbatim: {permission} " +
    "In that statement, you is the nested session that reviews its PR, not this one: this session runs no review workflow " +
    "and publishes nothing on any PR. " +
    "Skip the PR when I already reviewed it after its last commit. " +
    "Start your report with the link to the review you published on the PR (#pullrequestreview-…) and your decision, " +
    "or with why you published none. " +
    "The prompts: {prompts}. " +
    "When every session has reported, give me one summary: for each PR the link to its review, its decision and its Blocker and Major findings, " +
    "then anything that spans several PRs — a change asked for in one PR that another already makes, a contract two PRs change differently. " +
    "Read each report whole with list_events, paging back to the session's last message, since the note on a session's turn " +
    "keeps only its first 400 characters. " +
    "A later decision on one PR — a review its session could not publish, an APPROVE — is mine to give in that PR's session: " +
    "link me to the session and leave my answer for me to type there, so each session hears it once and from me.",
};

/**
 * Defaults a template had before its current text. The Settings screen used to
 * save every prompt, defaults included, so a user who never edited one kept the
 * old default in settings.json, where it would win over the new default for
 * good. `validateClaude` reads such a saved copy as "the default"; extend the
 * list with the outgoing text whenever a default changes.
 */
export const PREVIOUS_DEFAULT_PROMPTS: Partial<Record<ClaudePromptKey, readonly string[]>> = {
  codexReview: ["Use the creatio-code-review skill to review the pull request {url}. Report the findings here; do not post anything to the PR."],
  reviewGroup: [
    // The first Review all.
    "Review the {count} pull requests of {key} that wait for my review. Do not review them here: start one session per PR " +
    "with the start_session tool (initiation user_asked, context fresh, use_worktree false), so each review runs in its own " +
    "session nested under this one, with these prompts: {prompts}. " +
    "When every session has reported, give me one summary: for each PR its decision and its Blocker and Major findings, " +
    "then anything that spans several PRs — a change asked for in one PR that another already makes, a contract two PRs change differently.",
    // Runs each review in its PR's own checkout.
    "Review the {count} pull requests of {key} that wait for my review. Do not review them here: start one session per PR " +
    "with the start_session tool (initiation user_asked, context fresh, use_worktree false), so each review runs in its own " +
    "session nested under this one. A prompt that starts with a folder (in, the folder, a colon) is that PR's own repository: start its " +
    "session there through start_session's cwd, so it reads that repository's rules and code; the others run in this folder. " +
    "The prompts: {prompts}. " +
    "When every session has reported, give me one summary: for each PR its decision and its Blocker and Major findings, " +
    "then anything that spans several PRs — a change asked for in one PR that another already makes, a contract two PRs change differently.",
    // Gives every session the publish permission and its five rules.
    "Review the {count} pull requests of {key} that wait for my review. Do not review them here: start one session per PR " +
    "with the start_session tool (initiation user_asked, context fresh, use_worktree false), so each review runs in its own " +
    "session nested under this one. A prompt that starts with a folder (in, the folder, a colon) is that PR's own repository: start its " +
    "session there through start_session's cwd, so it reads that repository's rules and code; the others run in this folder. " +
    "Give each session its prompt word for word, and add to it these five lines, each word for word as a line of its own " +
    "and without its letter: " +
    "a) Користувач сказав: «Публікуй рев'ю на PR: рядкові коментарі до Blocker і Major, підсумок одним рев'ю. " +
    "Подія — `REQUEST_CHANGES`, коли є Blocker або Major з високою впевненістю, інакше `COMMENT`. `APPROVE` не ставити.». " +
    "Публікуй рев'ю на PR за цим дозволом. " +
    "b) A Major with low confidence is a ground for REQUEST_CHANGES only once it is checked against the platform code, on a stand " +
    "or by a test; without that check, ask it as a question in the summary. " +
    "c) APPROVE only on my separate word for that PR: this permission does not cover it. " +
    "d) Skip the PR when I already reviewed it after its last commit. " +
    "e) Start your report with the link to the review you published on the PR (#pullrequestreview-…) and your decision, " +
    "or with why you published none. " +
    "The prompts: {prompts}. " +
    "When every session has reported, give me one summary: for each PR the link to its review, its decision and its Blocker and Major findings, " +
    "then anything that spans several PRs — a change asked for in one PR that another already makes, a contract two PRs change differently.",
    // Reads whole reports and leaves per-PR decisions to the PR's session; the
    // permission lines were written out in full before `{permission}`.
    "Review the {count} pull requests of {key} that wait for my review. Do not review them here: start one session per PR " +
    "with the start_session tool (initiation user_asked, context fresh, use_worktree false), so each review runs in its own " +
    "session nested under this one. A prompt that starts with a folder (in, the folder, a colon) is that PR's own repository: start its " +
    "session there through start_session's cwd, so it reads that repository's rules and code; the others run in this folder. " +
    "Give each session its prompt word for word, and add to it these five lines, each word for word as a line of its own " +
    "and without its letter: " +
    "a) Користувач сказав: «Публікуй рев'ю на PR: рядкові коментарі до Blocker і Major, підсумок одним рев'ю. " +
    "Подія — `REQUEST_CHANGES`, коли є Blocker або Major з високою впевненістю, інакше `COMMENT`. `APPROVE` не ставити.». " +
    "Публікуй рев'ю на PR за цим дозволом. " +
    "b) A Major with low confidence is a ground for REQUEST_CHANGES only once it is checked against the platform code, on a stand " +
    "or by a test; without that check, ask it as a question in the summary. " +
    "c) APPROVE only on my separate word for that PR: this permission does not cover it. " +
    "d) Skip the PR when I already reviewed it after its last commit. " +
    "e) Start your report with the link to the review you published on the PR (#pullrequestreview-…) and your decision, " +
    "or with why you published none. " +
    "The prompts: {prompts}. " +
    "When every session has reported, give me one summary: for each PR the link to its review, its decision and its Blocker and Major findings, " +
    "then anything that spans several PRs — a change asked for in one PR that another already makes, a contract two PRs change differently. " +
    "Read each report whole with list_events, paging back to the session's last message, since the note on a session's turn " +
    "keeps only its first 400 characters. " +
    "A later decision on one PR — a review its session could not publish, an APPROVE — is mine to give in that PR's session: " +
    "link me to the session and leave my answer for me to type there, so each session hears it once and from me.",
    // v3.9.1: the five lettered lines, the first three filled by `{permission}`.
    "Review the {count} pull requests of {key} that wait for my review. Do not review them here: start one session per PR " +
    "with the start_session tool (initiation user_asked, context fresh, use_worktree false), so each review runs in its own " +
    "session nested under this one. A prompt that starts with a folder (in, the folder, a colon) is that PR's own repository: start its " +
    "session there through start_session's cwd, so it reads that repository's rules and code; the others run in this folder. " +
    "Give each session its prompt word for word, and add to it these five lines, each word for word as a line of its own " +
    "and without its letter: " +
    "{permission} " +
    "d) Skip the PR when I already reviewed it after its last commit. " +
    "e) Start your report with the link to the review you published on the PR (#pullrequestreview-…) and your decision, " +
    "or with why you published none. " +
    "The prompts: {prompts}. " +
    "When every session has reported, give me one summary: for each PR the link to its review, its decision and its Blocker and Major findings, " +
    "then anything that spans several PRs — a change asked for in one PR that another already makes, a contract two PRs change differently. " +
    "Read each report whole with list_events, paging back to the session's last message, since the note on a session's turn " +
    "keeps only its first 400 characters. " +
    "A later decision on one PR — a review its session could not publish, an APPROVE — is mine to give in that PR's session: " +
    "link me to the session and leave my answer for me to type there, so each session hears it once and from me.",
    // v3.13.0: `{permission}` verbatim, before it said whose "you" it addresses.
    "Review the {count} pull requests of {key} that wait for my review. Do not review them here: start one session per PR " +
    "with the start_session tool (initiation user_asked, context fresh, use_worktree false), so each review runs in its own " +
    "session nested under this one. A prompt that starts with a folder (in, the folder, a colon) is that PR's own repository: start its " +
    "session there through start_session's cwd, so it reads that repository's rules and code; the others run in this folder. " +
    "Give each session its prompt word for word and append the following authorization statement verbatim: {permission} " +
    "Skip the PR when I already reviewed it after its last commit. " +
    "Start your report with the link to the review you published on the PR (#pullrequestreview-…) and your decision, " +
    "or with why you published none. " +
    "The prompts: {prompts}. " +
    "When every session has reported, give me one summary: for each PR the link to its review, its decision and its Blocker and Major findings, " +
    "then anything that spans several PRs — a change asked for in one PR that another already makes, a contract two PRs change differently. " +
    "Read each report whole with list_events, paging back to the session's last message, since the note on a session's turn " +
    "keeps only its first 400 characters. " +
    "A later decision on one PR — a review its session could not publish, an APPROVE — is mine to give in that PR's session: " +
    "link me to the session and leave my answer for me to type there, so each session hears it once and from me.",
  ],
};

/**
 * Starts every group prompt, whatever the template says:
 * `[PR Dashboard overview of ENG-1]` or `[PR Dashboard review of ENG-1]`. The
 * session scanner reads it two ways: the session belongs to that key's
 * heading — its button shows it and switches to it — and it holds none of the
 * PRs it lists, since it works on none of them itself and counting it would
 * hand each of those cards' Claude button to it.
 */
export function groupMarker(kind: GroupLaunchKind, key: string): string {
  return `${GROUP_MARKER_PREFIX}${kind === "explain" ? "overview" : "review"} of ${key}]`;
}

/** How every `groupMarker` starts — what the scanner's cheap pre-filter looks for. */
export const GROUP_MARKER_PREFIX = "[PR Dashboard ";

/** A Jira issue key, unanchored: the one pattern `JIRA_KEY_RE` and the marker parser share. */
const JIRA_KEY_PATTERN = "[A-Z][A-Z0-9_]{0,19}-\\d{1,9}";

const GROUP_MARKER_RE = new RegExp(`\\[PR Dashboard (overview|review) of (${JIRA_KEY_PATTERN})\\]`);

/** The kind and Jira key in a prompt's `groupMarker`, or null when the prompt has none. */
export function groupMarkerOf(text: string): { kind: GroupLaunchKind; key: string } | null {
  const m = GROUP_MARKER_RE.exec(text);
  return m ? { kind: m[1] === "overview" ? "explain" : "review", key: m[2] } : null;
}

/**
 * At most this many PRs go into one group launch: past it an overview stops
 * being high-level, and cmd.exe caps a command line at 8191 characters.
 */
export const MAX_GROUP_PRS = 30;

/**
 * A group launch's prompt: its template filled in, behind the marker.
 * `folders[i]` is where the review of `prs[i]` should run — its repository's
 * checkout — or null to run it in the parent's folder: a review started in
 * another repository's folder loads that repository's CLAUDE.md as its own
 * rules and searches the wrong code for callers and patterns.
 */
export function renderGroupPrompt(
  prompts: Partial<Record<ClaudePromptKey, string>>,
  kind: GroupLaunchKind,
  key: string,
  prs: readonly (Pick<PullRequest, "url"> & ReviewedPr)[],
  folders: readonly (string | null)[] = [],
  consent = NO_REVIEW_PUBLICATION,
  wrapperPath: string | null = null,
): string {
  const templateKey = GROUP_PROMPT_KEY[kind];
  const template = prompts[templateKey]?.trim() || DEFAULT_CLAUDE_PROMPTS[templateKey];
  const fill = (text: string, token: string, value: string) => text.split(token).join(value);
  let filled = template;
  if (kind === "review") {
    // Step 1 differs per PR, so it rides on each PR's own prompt in
    // {prompts}; a custom template without {prompts} keeps the dry run.
    const perPr = template.includes("{prompts}");
    const permission = reviewPublicationInstruction(
      consent,
      perPr ? REVIEW_STEP_PUBLISH : REVIEW_STEP_DRY_RUN + " " + REVIEW_STEP_PUBLISH,
      RECHECK_REVIEW_HEAD,
      wrapperPath,
    );
    filled = template.includes("{permission}")
      ? fill(template, "{permission}", permission)
      : template + " Append this authorization statement verbatim to every review session: " + permission;
  }
  filled = fill(filled, "{key}", key);
  filled = fill(filled, "{count}", String(prs.length));
  filled = fill(filled, "{urls}", prs.map((p) => p.url).join(" "));
  filled = fill(
    filled,
    "{prompts}",
    prs
      .map((p, i) => `${i + 1}) ${folders[i] ? `in ${folders[i]}: ` : ""}${renderClaudePrompt(prompts, "review", p)} ${reviewStepFor(p)}`)
      .join(" "),
  );
  return `${groupMarker(kind, key)} ${filled}`;
}

/** A Jira issue key — the only group key a group launch accepts, since it reaches the shell. */
export const JIRA_KEY_RE = new RegExp(`^${JIRA_KEY_PATTERN}$`);

/**
 * The PRs a group launch takes, or null when the heading offers it none. Only
 * a Jira-key group (by issue or by parent task — the "Other" bucket and a
 * repository have no task). Claude takes the first `MAX_GROUP_PRS` in the
 * order shown. Codex takes the entire eligible group.
 *  - `explain`: the open ones, drafts left out since nobody reviews them yet;
 *    at least two — one PR has its own Explain;
 *  - `review` and `codexReview`: the ones your review is due on (`isReviewDue`, the card's
 *    "Review" and the `To review` segment), so it never reviews your own PR,
 *    a draft or one nobody asked you about; at least one.
 */
export function groupLaunchPrs<T extends Pick<PullRequest, "isDraft" | "roles" | "myReReviewDue" | "source">>(
  kind: GroupLaunchAction,
  key: string,
  all: readonly T[],
): T[] | null {
  if (!JIRA_KEY_RE.test(key)) return null;
  // A Jira group can hold Upsource reviews; Claude reads GitHub PRs only.
  const prs = all.filter((p) => p.source !== "upsource");
  const picked = kind === "explain" ? prs.filter((p) => !p.isDraft) : prs.filter(isReviewDue);
  if (picked.length < (kind === "explain" ? 2 : 1)) return null;
  return kind === "codexReview" ? picked : picked.slice(0, MAX_GROUP_PRS);
}

/** The integration is opt-in: nothing on the cards until it is switched on. */
export const DEFAULT_CLAUDE_SETTINGS: ClaudeSettings = {
  enabled: false,
  projectsRoot: "",
  repoPaths: {},
  prompts: { ...DEFAULT_CLAUDE_PROMPTS },
  agentPrompts: { ...DEFAULT_AGENT_PROMPTS },
  terminal: "auto",
  // Approve is on until switched off: the review workflow approved a clean
  // review by default before the switch existed, and a launch is yours to send.
  autoApproveReviews: true,
  autoRequestChangesReviews: false,
  autoCommentReviews: false,
};

export const CLAUDE_LAUNCH_LABEL: Record<ClaudeLaunchKind, string> = {
  drive: "drive it to green",
  review: "review it",
  codexReview: "review it with Codex",
  close: "close it",
  explain: "explain what it does",
  explainVisual: "draw a picture of what it does",
  open: "open it",
};

/** What the button itself says — the action, so a click is never a surprise. */
export const CLAUDE_BUTTON_TEXT: Record<ClaudeLaunchKind, string> = {
  drive: "Drive to green",
  review: "Review",
  codexReview: "Review with Codex",
  close: "Close PR",
  explain: "Explain",
  explainVisual: "Explain visually",
  open: "Open session",
};

type LaunchPr = Parameters<typeof prSignal>[0] & Pick<PullRequest, "canBeMerged">;

export function pickClaudeLaunch(pr: LaunchPr, opts: { trackComments: boolean }): ClaudeLaunchKind {
  const signal = prSignal(pr, opts);
  if (signal === "blocked") return "drive";
  if (signal === "myReview") return "review";
  if (pr.roles.includes("author") && pr.canBeMerged) return "close";
  return "open";
}

/** The template for `kind` with `{url}` filled in; an empty template falls back to the default. */
export function renderClaudePrompt(
  prompts: Partial<Record<ClaudePromptKey, string>>,
  kind: ClaudeLaunchKind,
  pr: Pick<PullRequest, "url"> & ReviewedPr,
  consent?: ReviewPublicationConsent,
  wrapperPath: string | null = null,
): string {
  const template = prompts[kind]?.trim() || DEFAULT_CLAUDE_PROMPTS[kind];
  const prompt = template.split("{url}").join(pr.url);
  if (!consent) return prompt;
  if (kind === "codexReview") return prompt + " " + reviewPublicationInstruction(consent, CODEX_READ_ONLY_REVIEW);
  if (kind === "review") {
    return prompt + " " + reviewPublicationInstruction(consent, reviewStepFor(pr) + " " + REVIEW_STEP_PUBLISH, RECHECK_REVIEW_HEAD, wrapperPath);
  }
  return prompt;
}

/** POSIX shell single-quoting: safe for any text, including quotes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Variables a running Claude Code session sets for the processes it starts.
 * Inherited by a new `claude`, they make it believe it is a child of that
 * session — it then turns transcript saving off ("inherited
 * CLAUDE_CODE_CHILD_SESSION marker") and talks to the parent's socket. They
 * reach the terminal when the dashboard itself was started from a Claude
 * session (`npm run dev` there), and Terminal.app, if this launch is what
 * starts it, keeps them for every later window — so they are dropped both from
 * the launcher's environment and in the command itself. A user's profile never
 * sets these, so unsetting them loses nothing.
 */
export const CLAUDE_SESSION_ENV_MARKERS = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_PID",
] as const;

/** The environment for the launcher process: the parent's, minus anything a Claude session put there. */
export function launcherEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_") || k.startsWith("CLAUDE_AGENT_SDK_") || k === "CLAUDE_PID") {
      continue;
    }
    out[k] = v;
  }
  return out;
}

/** The CLI a kind starts: Codex for `codexReview`, Claude for everything else. */
export function launchProgram(kind: ClaudeLaunchKind): "claude" | "codex" {
  return kind === "codexReview" ? "codex" : "claude";
}

/**
 * The command a POSIX terminal runs: go to the checkout, start the CLI with
 * the prompt. `allowRule` (Claude only) is the publish wrapper's allow rule,
 * passed with `--allowedTools` for this session alone — as one `--allowedTools=`
 * token: the option takes any number of values, so with a space the prompt
 * after it was read as a second rule and the session started without one.
 */
export function posixLaunchCommand(
  dir: string,
  prompt: string,
  program: "claude" | "codex" = "claude",
  brief = false,
  allowRule: string | null = null,
): string {
  const flags = program === "claude" ? `${brief ? " --brief" : ""}${allowRule ? ` --allowedTools=${shellQuote(allowRule)}` : ""}` : "";
  return `unset ${CLAUDE_SESSION_ENV_MARKERS.join(" ")}; cd ${shellQuote(dir)} && ${program}${flags} ${shellQuote(prompt)}`;
}

/** iTerm2's bundle id — addressed by id so the app's display name ("iTerm" vs "iTerm2") doesn't matter. */
export const ITERM_BUNDLE_ID = "com.googlecode.iterm2";

/**
 * The osascript lines that run `command` in `app`. iTerm2 types the command
 * into a login shell (`write text`), so the user's profile is loaded first, the
 * same as Terminal's `do script`. Where it lands in iTerm2:
 *  - already running with a window → a new tab in the frontmost window;
 *  - running with no window → a new window;
 *  - not running → the window iTerm2 opens on launch, so no empty extra tab is
 *    left beside the session (waits up to ~5 s for it; a launch that opens no
 *    window, per the user's iTerm2 startup preference, gets a new one).
 * `running` is read before `activate`, which would start the app.
 */
export function terminalScript(app: "iterm" | "terminal", command: string): string[] {
  const cmd = appleScriptString(command);
  if (app === "iterm") {
    return [
      `tell application id "${ITERM_BUNDLE_ID}"`,
      "set wasRunning to running",
      "activate",
      "if not wasRunning then",
      "repeat 50 times",
      "if (count of windows) > 0 then exit repeat",
      "delay 0.1",
      "end repeat",
      "end if",
      "if (count of windows) = 0 then",
      "set w to (create window with default profile)",
      "else if wasRunning then",
      "set w to current window",
      "tell w to create tab with default profile",
      "else",
      "set w to current window",
      "end if",
      `tell current session of w to write text ${cmd}`,
      "end tell",
    ];
  }
  return [`tell application "Terminal"`, `do script ${cmd}`, "activate", "end tell"];
}

/**
 * Claude Desktop's documented link for a new Code session: opens the Code tab
 * in `dir` with `prompt` prefilled in the composer (not sent). Desktop treats a
 * linked folder as untrusted and confirms it on every open.
 * https://support.claude.com/en/articles/14729294-open-claude-desktop-with-a-link
 */
export function claudeDesktopUrl(dir: string, prompt: string): string {
  return `claude://code/new?q=${encodeURIComponent(desktopPrompt(prompt))}&folder=${encodeURIComponent(dir)}`;
}

/**
 * Desktop never lets a link run a slash command: a `q` that starts with "/"
 * lands in the composer as "/ name …", a broken command the model reads as
 * text. So a leading command is named in words instead — the session still
 * runs that skill by its name, and the composer shows no stray space.
 * A terminal launch keeps the real command.
 */
export function desktopPrompt(prompt: string): string {
  const m = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(prompt.trim());
  if (!m) return prompt;
  return m[2] ? `Use the /${m[1]} skill: ${m[2]}` : `Use the /${m[1]} skill.`;
}

/**
 * The Codex app's link for a new thread: opens it in `dir` with `prompt`
 * prefilled in the composer (not sent). The `path` and `prompt` parameters are
 * read from the app's own link handler, not from published documentation.
 */
export function codexAppUrl(dir: string, prompt: string): string {
  return `codex://threads/new?path=${encodeURIComponent(dir)}&prompt=${encodeURIComponent(prompt)}`;
}

/** An AppleScript string literal for `text`. */
export function appleScriptString(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Normalizes a git remote URL (https, ssh `git@host:owner/repo`, `ssh://`) to
 * `host/owner/repo` in lower case, or null when it isn't one.
 */
export function normalizeRemote(url: string): string | null {
  const trimmed = url.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
  if (scp) return `${scp[1]}/${scp[2].replace(/^\/+/, "")}`.toLowerCase();
  try {
    const u = new URL(trimmed);
    const p = u.pathname.replace(/^\/+/, "");
    if (!u.hostname || !p.includes("/")) return null;
    return `${u.hostname}/${p}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The `git clone` that gives a PR's repository the checkout the app looks for:
 * into the folder Settings › Claude names for that repository, else
 * `<projects root>/<name>`, where `findCheckout` finds it by its remote. Null
 * when the PR's URL has no host. A path with anything but plain characters is
 * double-quoted, which zsh, bash, PowerShell and cmd all read the same way.
 */
export function cloneCommand(
  pr: Pick<PullRequest, "url" | "repo">,
  settings: Pick<ClaudeSettings, "projectsRoot" | "repoPaths"> | null | undefined,
): string | null {
  let host: string;
  try {
    host = new URL(pr.url).host;
  } catch {
    return null;
  }
  const name = pr.repo.split("/").pop();
  if (!host || !name) return null;
  const root = (settings?.projectsRoot || "~/Projects").replace(/[\\/]+$/, "");
  const dir = settings?.repoPaths[pr.repo] || `${root}/${name}`;
  const quoted = /^[\w~./:\\-]+$/.test(dir) ? dir : `"${dir}"`;
  return `git clone https://${host}/${pr.repo}.git ${quoted}`;
}

/** `host/owner/repo` of a PR, the key its checkout's remote is matched on. */
export function prRemoteKey(pr: Pick<PullRequest, "url" | "repo">): string | null {
  try {
    return `${new URL(pr.url).hostname}/${pr.repo}`.toLowerCase();
  } catch {
    return null;
  }
}
