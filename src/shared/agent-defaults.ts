import type { AgentEffort, AgentLanguage, AgentPromptKey, AgentRunKind, AgentScenario, AgentSettings } from "./types";

// The PR agent's defaults and the bounds of its numbers. Node-free like
// `notify.ts`, because the renderer value-imports it: the Agent tab of Settings
// starts from these defaults and its number fields use the same bounds the
// main process validates with (`validateAgent` in config.ts).

/** {url} is the PR's URL. Only the agent runs these; the Claude button's prompts are separate. */
export const DEFAULT_AGENT_PROMPTS: Record<AgentPromptKey, string> = {
  triage:
    "Explain what {url} changes and why: read the diff and the linked Jira task, then give a short summary — the problem, the approach, the risky parts — and end with the decisions only a human can make. Post nothing.",
  rereview:
    "/creatio-development:creatio-code-review {url} — a re-review: check every reply in my threads against the head commit, answer where a «fixed» isn't, resolve where the reply holds up, and leave design disputes to me.",
  afterMerge: "/twg-jira-resolve-merged-work {url} as a dry run: show what it would change in Jira and change nothing.",
  selfReview:
    "/creatio-development:creatio-code-review {url} — a self-review of my own PR before reviewers see it: run it with dryRun: true and post nothing. Then check its findings with /validate-and-fix-review-comments and fix only the confirmed ones as commits; where a finding is a business or design decision, change nothing and ask me.",
  validateComments:
    "/validate-and-fix-review-comments {url} — check every open reviewer comment on my PR against the head commit: fix the confirmed ones as commits and answer in each thread (what you fixed, or why not); where a comment is a business or product decision, change nothing and ask me.",
};

/**
 * Every earlier text of a default agent prompt. A prompt is stored empty while
 * it is the default (`toStoredSettings`), but a copy saved verbatim before that
 * — or a default a later release replaced — reads back as the current default,
 * so a changed default reaches everyone who never edited it. When you change a
 * default above, add its old text here.
 */
export const PREVIOUS_DEFAULT_AGENT_PROMPTS: Partial<Record<AgentPromptKey, readonly string[]>> = {};

/**
 * `--allowedTools` rules per kind of run — a starting point the Agent tab lets
 * you edit. These are only the first gate: every tool call also goes through
 * the agent's PreToolUse guard (`agent-guard.ts`), which the list here cannot
 * loosen — it judges each Bash command, holds Read/Grep/Glob to the run's own
 * folders, and refuses any tool it doesn't name, so a tool added here that the
 * guard doesn't know stays refused. Reviews and briefs read only and run no code from the PR's
 * repository: no `git` at all (its `--output`, `--ext-diff` and `--textconv`
 * write files or run programs), and `gh api` is held to plain GET by the guard.
 * Pushing is never granted here; drive pushes through the guard alone.
 */
export const DEFAULT_AGENT_TOOLS: Record<AgentRunKind, string[]> = {
  review: [
    "Read",
    "Grep",
    "Glob",
    "Skill",
    "Agent",
    "Workflow",
    "ToolSearch",
    "TaskCreate",
    "TaskUpdate",
    "Bash(gh pr view *)",
    "Bash(gh pr diff *)",
    "Bash(gh pr checks *)",
    "Bash(gh api *)",
    "Bash(gh auth status*)",
    "Bash(twg *)",
  ],
  brief: [
    "Read",
    "Grep",
    "Glob",
    "ToolSearch",
    "TaskCreate",
    "TaskUpdate",
    "Bash(gh pr view *)",
    "Bash(gh pr diff *)",
    "Bash(twg *)",
  ],
  rereview: [
    "Read",
    "Grep",
    "Glob",
    "Skill",
    "Agent",
    "Workflow",
    "ToolSearch",
    "TaskCreate",
    "TaskUpdate",
    "Bash(gh pr view *)",
    "Bash(gh pr diff *)",
    "Bash(gh api *)",
    // The re-review runs the review skill, which stops without the PR's Jira task.
    "Bash(twg *)",
  ],
  drive: [
    "Read",
    "Edit",
    "Write",
    "Grep",
    "Glob",
    "Skill",
    "Agent",
    "Workflow",
    "ToolSearch",
    "TaskCreate",
    "TaskUpdate",
    "Bash(gh pr view *)",
    "Bash(gh pr diff *)",
    "Bash(gh pr checks *)",
    "Bash(gh run view *)",
    // The review threads to answer, and anything else of this PR's — reads only (the guard holds them to it).
    "Bash(gh api *)",
    "Bash(git status*)",
    "Bash(git diff *)",
    "Bash(git log *)",
    "Bash(git show *)",
    "Bash(git merge-base *)",
    // A conflict is resolved by merging the base branch in (never by a rebase).
    "Bash(git merge *)",
    "Bash(git add *)",
    "Bash(git commit *)",
    // A self-review reads the PR's Jira task (the review skill stops without its acceptance criteria).
    "Bash(twg *)",
    // No test commands by default: a test runs your repository's code, and the
    // session can edit that code. Add them in Settings › Agent › Permissions if
    // you accept that; CI checks every push either way.
  ],
  afterMerge: ["Read", "Grep", "Glob", "Skill", "ToolSearch", "TaskCreate", "TaskUpdate", "Bash(gh pr view *)", "Bash(gh api *)", "Bash(twg *)"],
};

/**
 * The version of the default tool lists. A saved list is yours and is kept as
 * you left it — but rules added to the defaults later would then never reach
 * it, so each version names what it added, and loading a list saved under an
 * older version adds those rules (once: the list is saved at this version).
 */
export const AGENT_TOOLS_VERSION = 4;
export const AGENT_TOOL_ADDITIONS: ReadonlyArray<{ version: number; add: Partial<Record<AgentRunKind, string[]>> }> = [
  // Drive couldn't merge the base in (a conflict) nor read the threads it answers: every drive ended "No commits".
  { version: 2, add: { drive: ["Bash(gh pr diff *)", "Bash(gh api *)", "Bash(git show *)", "Bash(git merge-base *)", "Bash(git merge *)"] } },
  // The self-review of your own PR runs the review skill, which reads the PR's Jira task.
  { version: 3, add: { drive: ["Bash(twg *)"] } },
  // The re-review runs the same skill: without twg every re-review aborted and said "nothing to post".
  { version: 4, add: { rereview: ["Bash(twg *)"] } },
];

/** A saved tool list brought up to date: the rules added to the defaults since it was saved, appended. */
export function migrateTools(kind: AgentRunKind, saved: readonly string[], savedVersion: number): string[] {
  const out = [...saved];
  for (const step of AGENT_TOOL_ADDITIONS) {
    if (step.version <= savedVersion) continue;
    for (const rule of step.add[kind] ?? []) if (!out.includes(rule)) out.push(rule);
  }
  return out;
}

export const DEFAULT_AGENT_SIGNATURE = "🤖 Prepared by the PR agent (Claude Code) on my behalf. Reply here — I read every reply.";

/** The efforts an agent run takes, "" first (Claude Code's default, or per kind of run the agent's own). */
export const AGENT_EFFORTS: readonly AgentEffort[] = ["", "low", "medium", "high"];

/**
 * A model as it may go on Claude Code's command line: an alias (`sonnet`) or a
 * model id (`claude-sonnet-5-5`, `fable[1m]`) — never something that starts
 * with a dash and reads as a flag.
 */
export function isModelName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/.test(value);
}

/**
 * Per kind of run, "" = the agent's own model and effort. A brief reads the
 * diff and writes prose — Sonnet does that at a fraction of Opus's cost (on a
 * subscription, of its limit); the other kinds start as the agent's.
 */
export const DEFAULT_AGENT_RUN_MODELS: AgentSettings["runModels"] = {
  review: { model: "", effort: "" },
  brief: { model: "sonnet", effort: "" },
  rereview: { model: "", effort: "" },
  drive: { model: "", effort: "" },
  afterMerge: { model: "", effort: "" },
};

/** The model and effort a run of this kind is started with: its own, else the agent's; "" leaves Claude Code's default. */
export function runModelFor(s: Pick<AgentSettings, "model" | "effort" | "runModels">, kind: AgentRunKind): { model: string; effort: AgentEffort } {
  const own = s.runModels?.[kind];
  return { model: own?.model || s.model, effort: own?.effort || s.effort };
}

/** The runs whose prompt starts the review skill's workflow: a review, a re-review, the self-review of your own PR. */
export function runsReviewWorkflow(scenario: AgentScenario, reasons: readonly string[] | undefined): boolean {
  return scenario === "review" || scenario === "rereview" || (scenario === "drive" && (reasons ?? []).includes("self"));
}

/**
 * The session rule behind `sonnetReviewers`. The creatio-code-review workflow
 * takes `reviewerModel: "sonnet"` and then runs each reviewer as the plugin's
 * `<reviewer>-sonnet` agent, pinned to Sonnet in its frontmatter — the
 * Workflow runtime's `agent()` has no model option of its own. Without it the
 * six reviewers and the context, synthesis and publish stages all inherit the
 * session's model.
 */
export const SONNET_REVIEWERS_RULE =
  'When you start the review skill\'s workflow, pass reviewerModel: "sonnet" in its args too, with the others: its reviewer subagents then run on Sonnet. ' +
  "If the workflow takes no such argument, go on without it.";

/**
 * The session rule behind `sonnetSmallPrs`: the workflow's `model` argument
 * moves every stage to Sonnet (its `review-agent-sonnet` and
 * `<reviewer>-sonnet` agents). On 2026-11-25 a 54-line PR's review cost about
 * $8 on Opus, a dozen agents with the context stage alone at ~$2.
 */
export const SONNET_WORKFLOW_RULE =
  'When you start the review skill\'s workflow, pass model: "sonnet" and reviewerModel: "sonnet" in its args too, with the others: this PR is small, so every stage of the workflow runs on Sonnet. ' +
  "If the workflow takes no such argument, go on without it.";

/**
 * Bounds of every number the agent takes. Out-of-range values are clamped by
 * the validator and flagged by the Settings field, so the two can't disagree.
 */
export const AGENT_BOUNDS = {
  maxLines: { min: 1, max: 100_000 },
  maxFiles: { min: 1, max: 5_000 },
  maxAttempts: { min: 1, max: 10 },
  minApprovals: { min: 0, max: 10 },
  // Every run in flight goes on past the usage cap, so more at a time overshoots it further.
  parallel: { min: 1, max: 5 },
  perDay: { min: 1, max: 500 },
  usageCap: { min: 0, max: 100 },
  costPerDay: { min: 0, max: 10_000 },
  maxMinutes: { min: 5, max: 240 },
  settleMinutes: { min: 0, max: 240 },
  promoteAfter: { min: 1, max: 100 },
  logRetentionDays: { min: 1, max: 365 },
  diagramMinLines: { min: 0, max: 100_000 },
} as const;

export type AgentBoundKey = keyof typeof AGENT_BOUNDS;

/**
 * Off until switched on — and then at work right away: every scenario is On,
 * the settings the agent has been run with day to day, so a fresh install
 * works the way it is meant to without a round of tuning first. Shadow stays a
 * per-scenario choice (it prepares and waits for your Send). A merge is never
 * automatic: it is only offered, and happens on your click.
 */
export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  enabled: false,
  model: "",
  effort: "",
  runModels: DEFAULT_AGENT_RUN_MODELS,
  sonnetReviewers: true,
  sonnetSmallPrs: true,
  keepAwake: true,
  language: "en",
  worktreeDir: "",
  removeWorktree: true,
  cloneMissing: true,
  repos: [],
  scenarios: {
    review: { mode: "on", maxLines: 400, maxFiles: 15, teamRequests: false, drafts: false, holdApproveOnChangeRequest: false },
    brief: { mode: "on" },
    rereview: { mode: "on", resolve: true, approve: true },
    merge: {
      mode: "offer",
      requireAllReviewers: true,
      minApprovals: 0,
      requireThreadsResolved: true,
      requireChecksGreen: true,
      method: "github",
      deleteBranch: true,
    },
    // Off: a self-review usually doubles one done while working on the task (the SDLC flow), at a review's cost.
    selfReview: { mode: "off" },
    driveCi: { mode: "on", maxAttempts: 2 },
    driveComments: { mode: "on" },
    reapprove: { mode: "on", askReviewers: true },
  },
  limits: {
    parallel: 2,
    perDay: 30,
    // A fifth of each window stays yours; a budget is opt-in — on a subscription the dollars are only a measure.
    usageCap: 80,
    costPerDay: 0,
    maxMinutes: 30,
    quietHours: { enabled: false, from: "20:00", to: "08:00" },
    // Authors (and their own agents) push every 10–30 min: a review of a head
    // replaced while it ran is a whole run for nothing.
    settleMinutes: 15,
    promoteAfter: 10,
  },
  permissions: { tools: DEFAULT_AGENT_TOOLS, toolsVersion: AGENT_TOOLS_VERSION, pushOwnBranch: true, fullContextDrive: true },
  // A small PR reads fine without a picture; each diagram is a model run of its own.
  diagrams: { enabled: true, minLines: 100, post: true, model: "sonnet" },
  companion: { headerChip: true, trayState: true },
  notifications: { needsYou: true, failed: true, finished: false },
  policy: { signature: DEFAULT_AGENT_SIGNATURE, logRetentionDays: 30 },
};

/** "HH:MM" on a 24-hour clock. */
export function isClockTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/** The languages the agent can speak to you in, in the order Settings shows them. */
export const AGENT_LANGUAGES: ReadonlyArray<{ id: AgentLanguage; label: string; name: string }> = [
  { id: "en", label: "English", name: "English" },
  { id: "uk", label: "Українська", name: "Ukrainian" },
  { id: "pl", label: "Polski", name: "Polish" },
];

export function isAgentLanguage(value: unknown): value is AgentLanguage {
  return AGENT_LANGUAGES.some((l) => l.id === value);
}

/**
 * The session rule for the language: everything the user reads in the app is
 * in it, everything that leaves for GitHub, git or Jira is not — a review
 * comment is read by the PR's author and the team, not by the user.
 */
export function languageRule(language: AgentLanguage): string {
  const name = (AGENT_LANGUAGES.find((l) => l.id === language) ?? AGENT_LANGUAGES[0]).name;
  return (
    `Write everything meant for the user in ${name}: the task list (TaskCreate/TaskUpdate), your messages, the brief or report in your final message, ` +
    `and the text of the prd-result block — its summary, questions, options and findings (keep its JSON keys and severity values as they are). ` +
    `Its author questions are not for the user: a review asks them on the PR, so write them in the language the review comments would use, not in the user's language. ` +
    `This does not apply to what goes out to others: review comments, thread replies, commit messages and anything written to GitHub or Jira keep the language they would have anyway. ` +
    `Code, identifiers, file paths and quotes stay as they are.`
  );
}
