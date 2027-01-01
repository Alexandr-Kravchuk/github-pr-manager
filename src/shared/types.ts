/**
 * Domain types for the pull-request dashboard.
 * Raw GraphQL responses are mapped into these types in `github.ts`.
 */
import type { CloseStaleOptions, CloseStaleResult, JiraTaskInfo } from "./stale";
import type { GroupLaunchAction } from "./claude-launch";
import type { BlockerPr, PrRef } from "./pr-dependency";
import type { ViewMode } from "./view-mode";

/** Normalized check (CI) state on top of GitHub's various terms. */
export type CheckState =
  | "success"
  | "failure"
  | "pending"
  | "neutral"
  | "skipped"
  | "unknown";

export type ReadinessState = "completed" | "passed" | "failed" | "pending" | "canceled" | "absent" | "inaccessible" | "skipped" | "neutral";

export interface ReviewReadiness {
  /** Exact dashboard head the evidence was requested for. */
  sha: string | null;
  copilot: { state: ReadinessState; detail?: string; reviewUrl?: string };
  ci: { state: ReadinessState; detail?: string; checks: Array<{ name: string; state: ReadinessState }> };
}

/** PR-level review decision. */
export type ReviewDecision =
  | "APPROVED"
  | "CHANGES_REQUESTED"
  | "REVIEW_REQUIRED"
  | null;

/**
 * Why this PR shows up on the dashboard.
 *
 * - `author` — you opened it;
 * - `reviewer` — your review is requested, personally or via one of your teams;
 * - `reviewed` — you already submitted a review on it. GitHub clears the review
 *   request the moment you review, so the PR stops matching
 *   `review-requested:@me`; `reviewed-by:@me` is what keeps it on the dashboard.
 *
 * `reviewed` is a **passive** role: nobody is waiting on you, so on its own it
 * does not make the PR need attention — only its return to your court does (see
 * `applyActivity` in state.ts). A re-request puts `reviewer` back alongside it.
 */
export type PrRole = "author" | "reviewer" | "reviewed";

/**
 * A configured GitHub host, with the access token already resolved to a literal
 * (Bearer) value. Built in the main process from a {@link SettingsHost} by
 * resolving the `gh` CLI token for the host — see `config.ts`.
 */
export interface HostConfig {
  /** Human-readable host name for the UI, e.g. "GitHub" or "Creatio GHE". */
  label: string;
  /** Full URL of the GraphQL endpoint, e.g. https://api.github.com/graphql. */
  graphqlUrl: string;
  /** Resolved access token (sent as `Authorization: Bearer <token>`). */
  token: string;
  /** Repositories in "owner/name" form. */
  repos: string[];
  /** See {@link SettingsHost.allRepos}. */
  allRepos?: boolean;
  /** See {@link SettingsHost.searchLimit}. */
  searchLimit?: number;
}

/**
 * A host as stored in the user's settings file — credential-free. The token is
 * resolved at fetch time via the `gh` CLI from `graphqlUrl`, so it is never
 * persisted to disk.
 */
export interface SettingsHost {
  label: string;
  graphqlUrl: string;
  repos: string[];
  /**
   * Search every repository on the host instead of only `repos`: the searches
   * are all scoped to you (`author:@me`, `review-requested:@me`, …), so without
   * the `repo:` filter they find your PRs wherever they are. Opt-in so an
   * existing host keeps its narrower scope. Absent = false.
   */
  allRepos?: boolean;
  /**
   * How many PRs each search returns (GitHub's `first:`, 1–100). Absent = 25.
   * Each search is capped separately, so the dashboard can show more than this.
   */
  searchLimit?: number;
}

/**
 * Appearance preference. "system" follows the OS light/dark setting (the
 * default); "light"/"dark" force that theme regardless of the OS. Applied in the
 * main process via `nativeTheme.themeSource`, which drives the renderer's
 * `prefers-color-scheme` and the native window chrome alike.
 */
export type ThemePreference = "system" | "light" | "dark";

/** The app's look, independent of light/dark (Settings › Appearance). */
export type UiStyle =
  | "flat"
  | "neumorphism"
  | "softui"
  | "claymorphism"
  | "neobrutalism"
  | "bento"
  | "glassmorphism"
  | "terminal"
  | "paper"
  | "creatio";

/** The header's weather icon, chosen from the current weather (shared/weather.ts). */
export type WeatherKind = "clear-day" | "clear-night" | "clouds" | "fog" | "rain" | "snow" | "thunder";

/**
 * The header's weather. `off` while neither a city nor a location is set (the
 * header shows nothing). `fromLocation` marks an answer for the location
 * chosen in Settings rather than the typed city. `error` when the place is not
 * found or Open-Meteo did not answer.
 */
export type WeatherStatus =
  | { state: "off" }
  | { state: "ok"; kind: WeatherKind; place: string; temperatureC: number; fetchedAt: number; fromLocation?: boolean }
  | { state: "error"; message: string };

/**
 * How a "Use my location" attempt ended (main/locate.ts) and the weather
 * after it. Only `granted` saves anything.
 */
export interface WeatherLocateResult {
  outcome: "granted" | "denied" | "failed" | "unavailable" | "timeout";
  message?: string;
  weather: WeatherStatus;
}

/**
 * Jira connection for parent-task grouping — credential-free, like the rest of
 * settings. The API token is stored separately (encrypted via Electron
 * `safeStorage`), never here. `undefined` means Jira grouping is not set up.
 */
export interface JiraSettings {
  /** Site base URL, e.g. "https://your-org.atlassian.net". */
  baseUrl: string;
  /**
   * Atlassian account email — the username half of the API-token Basic auth.
   * Only the API-token fallback needs it; the `twg` CLI signs in on its own.
   */
  email?: string;
}

/**
 * Optional Upsource (JetBrains code review) connection. Its reviews are listed
 * next to the PRs. Only the server's address lives here; the Hub permanent
 * token is stored encrypted on its own (`main/upsource.ts`), like Jira's.
 */
export interface UpsourceSettings {
  /** Server origin, e.g. "https://upsource.example.com". */
  baseUrl: string;
}

/** Which PR events raise a desktop notification. Each maps to a group agreed
 *  with the user — see `shared/notify.ts` for the exact transitions. */
export interface NotificationEventToggles {
  /**
   * "Your turn to act": you were requested as a reviewer, or a change was
   * requested / a comment left unanswered on a PR you authored.
   */
  yourTurn: boolean;
  /** CI went red on a PR you authored. */
  ciFailed: boolean;
  /** Good news on a PR you authored: a human approval landed. */
  goodNews: boolean;
}

/**
 * Desktop-notification preferences. Delivery (native window / sound) is
 * independent from *which* events fire: both default on, except `sound`, which
 * is opt-in so the first event doesn't startle. When `native` and `sound` are
 * both on the OS plays its own sound; with `native` off, `sound` falls back to
 * a synthesized beep in the renderer.
 */
export interface NotificationSettings {
  /** Master switch — off silences everything regardless of the toggles below. */
  enabled: boolean;
  /** Show a native OS notification (Notification Center / Action Center). */
  native: boolean;
  /** Play a sound alongside the event. */
  sound: boolean;
  events: NotificationEventToggles;
}

/**
 * "Start a Claude session on this PR" — opt-in. A click opens a terminal in the
 * PR's local checkout and runs `claude` with a prompt picked from the PR's state
 * (see `shared/claude-launch.ts`).
 */
export type ClaudeTerminal = "auto" | "iterm" | "terminal" | "desktop";

export interface ReviewPublicationConsent {
  autoApproveReviews: boolean;
  autoRequestChangesReviews: boolean;
}

export interface ClaudeSettings extends ReviewPublicationConsent {
  enabled: boolean;
  /** Folder whose subfolders are searched for a checkout by git remote; "" = ~/Projects. */
  projectsRoot: string;
  /** Explicit checkout per "owner/name" — wins over the search. */
  repoPaths: Record<string, string>;
  /**
   * Prompt template per launch kind; `{url}` is the PR URL. `explainGroup` and
   * `reviewGroup` are the group heading's "Explain all" and "Review all":
   * `{key}`, `{count}`, `{urls}` and, for the review, `{prompts}`.
   */
  prompts: Record<"drive" | "review" | "codexReview" | "close" | "explain" | "explainVisual" | "open" | "explainGroup" | "reviewGroup", string>;
  /**
   * Prompts only the PR agent runs (see `AgentSettings`). Kept apart from
   * `prompts` on purpose: those keys are the Claude button's launch kinds, and a
   * key there would show up in the button's menu and its IPC allow-list.
   */
  agentPrompts: Record<AgentPromptKey, string>;
  /**
   * Where the session opens. `auto` takes iTerm2 when it is installed, else
   * Terminal (macOS; a `cmd` window on Windows). The system's "default
   * terminal" is not consulted: macOS has no such setting a launcher can ask.
   * `desktop` opens the Code tab of Claude Desktop through its
   * `claude://code/new` link instead — on every platform, but the prompt is
   * only prefilled (Enter sends it) and Desktop asks to confirm the folder on
   * every launch. `iterm` / `terminal` fall back to `auto` off macOS.
   */
  terminal: ClaudeTerminal;
}

/** Persisted application settings (userData/settings.json) — no tokens. */
export interface Settings {
  /** Auto-refresh interval in seconds. */
  pollIntervalSeconds: number;
  /** Start the app automatically at login (applied only in the packaged app). */
  launchAtLogin: boolean;
  /** Periodically check for and install updates (electron-updater). */
  autoUpdate: boolean;
  /**
   * Closing the window hides it to the tray instead of quitting. The app keeps
   * polling and notifying; Quit lives in the tray menu.
   */
  closeToTray: boolean;
  /** Light/dark appearance, or follow the OS. */
  theme: ThemePreference;
  /**
   * The app's look, on top of the light/dark theme: `flat` (the default — and
   * what an absent value means), `neumorphism` (cards and controls raised out
   * of a canvas of their own colour by a light and a dark shadow), `softui`
   * (the same idea made of pills and big radii, with one orange accent) or
   * `claymorphism` (puffy pastel cards with big radii and inner shadows) or
   * `neobrutalism` (thick ink outlines, hard offset shadows, loud colours),
   * `bento` (a bento grid: borderless rounded cells, some twice as wide) or
   * `glassmorphism` (frosted translucent cards over a colourful backdrop),
   * `terminal` (a monospace TUI: square boxes, inverse-video selection),
   * `paper` (a Notion-like page: ghost buttons, serif headings) or
   * `creatio` (Creatio Freedom UI: Montserrat, the violet wallpaper, tabs).
   */
  uiStyle?: UiStyle;
  /**
   * Whether a draft PR's card and tile carry a diagonal hatch behind their
   * content (Settings › Display). On by default — absent reads as on.
   */
  highlightDrafts: boolean;
  /**
   * Whether an unread-comment count is kept per PR. Off drops that one channel:
   * `hasNewActivity` never gets set, so the `New comments` chip, the card badge
   * with its `Mark as seen` button, the header stat and the `newOnly` filter all
   * go away.
   *
   * It also mutes the other two comment-shaped signals that would otherwise
   * still light a card up: a comment awaiting your reply (`hasUnaddressedComments`)
   * and unresolved threads (`unresolvedThreads`) stop turning a card red and
   * stop counting towards `needsAttention` while the setting is off — see
   * `applyActivity` and `prSignal`. They still `notify` (that channel is
   * separate — see `notify.ts`), and they still count as work owed once the
   * setting is back on.
   *
   * And it changes WHERE the view comes from: while off, no displayed signal is
   * derived from the stored seen-snapshot. `returnedToMe`'s push term becomes
   * "the author pushed after my last review" ({@link viewerReviewedAt}) instead
   * of "newer than my snapshot", and `markSeen` writes nothing — so opening a PR
   * cannot change the dashboard, and what it shows before the click is already
   * the true state rather than one that corrects itself on a glance. The price,
   * accepted deliberately: a PR where the viewer left only a plain "Comment"
   * review has no review timestamp to measure against and stays quiet, and the
   * `returned_to_me` notification is limited to the same live condition.
   *
   * Two further consequences worth knowing before changing this: `prSignal`'s
   * `waiting` branch tests `!hasNewActivity`, so your own PR that is awaiting
   * review and picks up a comment keeps the grey `waiting` accent instead of
   * turning amber; and `hashSnapshot` stops hashing `totalComments`, so a comment
   * count that moves on its own no longer pushes a snapshot — but a real new
   * comment also bumps the PR's `updatedAt`, which stays hashed because the card
   * renders it, so comment ticks are NOT silenced.
   *
   * For someone who reads comments in GitHub itself and doesn't want the
   * dashboard to keep a second unread state.
   */
  trackComments: boolean;
  /** Desktop-notification preferences. */
  notifications: NotificationSettings;
  hosts: SettingsHost[];
  /** Optional Jira connection for parent-task grouping (token stored separately). */
  jira?: JiraSettings;
  /** Optional Upsource connection: its reviews join the list (token stored separately). */
  upsource?: UpsourceSettings;
  /** Claude session launcher (off by default). */
  claude: ClaudeSettings;
  /**
   * The city whose current weather the header draws ("Kyiv" or "Kyiv,
   * Ukraine"). Empty falls back to the location saved by "Use my location"
   * (main/weather-location.ts), and with neither the header shows no weather
   * and nothing is sent.
   */
  weatherCity?: string;
  /**
   * Days a PR stays open before it is marked stale and, when it is yours, can
   * be closed together with its Jira task. 0 switches it off. See `shared/stale.ts`.
   */
  staleAfterDays: number;
  /** The PR agent (off by default). */
  agent: AgentSettings;
}

/** The prompts only the PR agent uses, next to the Claude button's ones. */
export type AgentPromptKey = "triage" | "rereview" | "afterMerge" | "selfReview" | "validateComments";

/** Off never runs; shadow does the work and waits for you before posting; on posts and tells you after. */
export type AgentMode = "off" | "shadow" | "on";

/** The language the agent speaks to you in (`AGENT_LANGUAGES` in agent-defaults.ts). */
export type AgentLanguage = "en" | "uk" | "pl";

/** The kinds of session the agent starts — each has its own tool set. */
export type AgentRunKind = "review" | "brief" | "rereview" | "drive" | "afterMerge";

/** An agent run's effort; "" = Claude Code's default (per kind of run: the agent's own `effort`). */
export type AgentEffort = "" | "low" | "medium" | "high";

/** A merge method, in `gh pr merge` terms. */
export type MergeMethod = "merge" | "squash" | "rebase";

/**
 * The PR agent: it works on your PRs in the background with Claude Code.
 * Everything that can be tuned is here (see the Agent tab of Settings); the
 * hard safety rails — merging only on your click, never pushing to anyone
 * else's branch, never skipping permission checks — are deliberately not.
 */
export interface AgentSettings {
  enabled: boolean;
  /** Model for agent runs; "" = Claude Code's default. */
  model: string;
  /** Effort for agent runs; "" = Claude Code's default. */
  effort: AgentEffort;
  /**
   * Model and effort per kind of run, over `model` / `effort` above: "" takes
   * those (`runModelFor` in agent-defaults.ts). A brief only reads and writes
   * prose, so it starts on Sonnet.
   */
  runModels: Record<AgentRunKind, { model: string; effort: AgentEffort }>;
  /**
   * The review skill's workflow runs its reviewer subagents on Sonnet: a
   * review, a re-review and a self-review pass it `reviewerModel: "sonnet"`.
   */
  sonnetReviewers: boolean;
  /**
   * A review of a PR under the review limit (`isBigPr` false) runs its whole
   * workflow on Sonnet — context, reviewers, synthesis and publish — passing
   * it `model: "sonnet"`; a big PR keeps the reviewers-only rule above.
   */
  sonnetSmallPrs: boolean;
  /**
   * While a run works on AC power, the app asks the OS not to put the
   * computer to sleep (`powerSaveBlocker`). A run's time limit counts awake
   * time only either way (`awakeDeadline`), so a run the OS put to sleep goes
   * on after the wake.
   */
  keepAwake: boolean;
  /**
   * What the agent writes to you in: its task list, questions, briefs and
   * results. What it posts on GitHub, commits or writes to Jira is not affected.
   */
  language: AgentLanguage;
  /** Where each run's git worktree goes; "" = `<checkout>/.claude/worktrees`. */
  worktreeDir: string;
  /** Remove a run's worktree once its PR is merged or closed. */
  removeWorktree: boolean;
  /**
   * A PR whose repository has no checkout of yours: the agent clones it into a
   * folder of its own (`userData/agent/clones`, blobless) instead of skipping it.
   */
  cloneMissing: boolean;
  /** "owner/name" the agent may work in; empty = every repository (with a checkout, or one the agent clones). */
  repos: string[];
  scenarios: {
    /**
     * A review requested of you personally, at any size. `maxLines` /
     * `maxFiles` are the limit between a small PR and a big one (`isBigPr`):
     * a small one's whole workflow may run on Sonnet (`sonnetSmallPrs`).
     */
    review: {
      mode: AgentMode;
      maxLines: number;
      maxFiles: number;
      /** Also take requests made of a team you are in (off: they would eat the daily limit). */
      teamRequests: boolean;
      /** Also review drafts (off: a draft is picked up once it is marked ready). */
      drafts: boolean;
      /** Hold the approve while another reviewer's change request is open. */
      holdApproveOnChangeRequest: boolean;
    };
    /**
     * Read by older releases only: they wrote a brief of a PR over the limit
     * before its review. The agent writes no briefs now — a big PR goes
     * straight to the review — and nothing reads this; it is still validated
     * and saved so an older build finds the shape it expects.
     */
    brief: { mode: "off" | "on" };
    /** The author replied in your threads. */
    rereview: { mode: AgentMode; resolve: boolean; approve: boolean };
    /** Your PR is ready to merge: offer the Merge button (the agent never merges itself). */
    merge: {
      mode: "off" | "offer";
      requireAllReviewers: boolean;
      /** At least this many approvals, whoever gave them; 0 is off. */
      minApprovals: number;
      requireThreadsResolved: boolean;
      requireChecksGreen: boolean;
      /** "github" takes the repository's own suggestion. */
      method: "github" | MergeMethod;
      deleteBranch: boolean;
    };
    /**
     * Your PR, before reviewers see it: a self-review of each head you push
     * (the review in dry run, its findings validated, the confirmed ones fixed).
     */
    selfReview: { mode: AgentMode };
    /** Your PR fails CI or has a conflict. */
    driveCi: { mode: AgentMode; maxAttempts: number };
    /** Reviewers commented on your PR. */
    driveComments: { mode: AgentMode };
    /**
     * An approval dismissed by a push that only brought in the base branch
     * (`shared/agent-reapprove.ts`): yours on someone's PR is given again; on
     * your PR, the reviewers whose approvals went are asked again.
     */
    reapprove: { mode: AgentMode; askReviewers: boolean };
  };
  limits: {
    parallel: number;
    perDay: number;
    /**
     * No new run starts while Claude's session (5-hour) or weekly window is
     * used to this percent or more — the rest is left for your own work
     * (`usageHold`). 0 is off; the limit itself holds the queue either way.
     */
    usageCap: number;
    /**
     * No new run starts once the runs finished today (the local day, as
     * `perDay` counts) cost this many dollars at API prices — what Claude
     * reports as `total_cost_usd`, a measure of usage on a subscription. 0 is off.
     */
    costPerDay: number;
    /** A run is stopped (and handed to you) after this many minutes. */
    maxMinutes: number;
    /** No new run starts between `from` and `to` ("HH:MM", may wrap past midnight). */
    quietHours: { enabled: boolean; from: string; to: string };
    /**
     * A review, brief or re-review the agent plans itself waits until the PR
     * has had no push, author's reply or review request for this many minutes
     * (`settlesUntil` in agent-policy.ts); 0 starts it at once. What you ask for never waits.
     */
    settleMinutes: number;
    /** Suggest switching a scenario from shadow to on after this many results accepted unchanged. */
    promoteAfter: number;
  };
  permissions: {
    /** `--allowedTools` rules per kind of run. */
    tools: Record<AgentRunKind, string[]>;
    /** The defaults' version these lists were saved under (`AGENT_TOOLS_VERSION`): newer default rules are added on load. */
    toolsVersion: number;
    /** Allow pushing to the head branch of your own PR (drive). */
    pushOwnBranch: boolean;
    /**
     * A drive on your own PR runs with your whole Claude setup — CLAUDE.md,
     * hooks, plugins, MCP servers, any folder and command — instead of
     * isolated; writes to GitHub stay with the app.
     */
    fullContextDrive: boolean;
  };
  /**
   * Mermaid diagrams of the change (`shared/agent-diagrams.ts`), drawn by a
   * short model run of their own after a review or a brief, shown on its card.
   */
  diagrams: {
    enabled: boolean;
    /** Only for a PR with at least this many changed lines (additions + deletions). */
    minLines: number;
    /** Post them with the review, as one comment — unless the PR has a Mermaid diagram already. */
    post: boolean;
    /** Model for the drawing run; "" = Claude Code's default. */
    model: string;
  };
  companion: { headerChip: boolean; trayState: boolean };
  notifications: { needsYou: boolean; failed: boolean; finished: boolean };
  policy: {
    /** Appended to everything the agent posts; it cannot be removed, only reworded. */
    signature: string;
    logRetentionDays: number;
  };
}

/** Where Jira data comes from: the `twg` CLI's own sign-in, or the stored API token. */
export type JiraSource = "twg" | "token";

/** State of the Atlassian `twg` CLI, the primary Jira source. */
export interface TwgStatus {
  /**
   * `signed-in`: `twg whoami` answered; `signed-out`: twg is installed but has
   * no usable login; `not-installed`: no `twg` on PATH; `error`: anything else;
   * `checking`: not known yet — `twg whoami` is still running.
   */
  state: "signed-in" | "signed-out" | "not-installed" | "error" | "checking";
  /** Display name of the signed-in account. */
  account?: string;
  /** twg's own message for `signed-out` / `error`. */
  message?: string;
}

/** Whether `getJiraStatus` reuses the last twg status or waits for a new `twg whoami`. */
export type JiraStatusMode = "cached" | "fresh";

/** Jira setup state for the UI, from the main process. */
export interface JiraStatus {
  /**
   * true when the site URL is set AND a source is set up: twg is installed (in
   * any sign-in state), or an API token and the account email are stored. Not
   * "works right now" — see `jiraConfigured`; the `auth` health reports that.
   */
  configured: boolean;
  /** The `twg` CLI, tried before the API token. */
  twg: TwgStatus;
  /** The source that can sign in now — twg signed in, else a token with its email — or null when none can. */
  signInSource: JiraSource | null;
  /**
   * The configured Jira site origin, or null when none is set. Carried here
   * because the renderer needs it to link a PR's issue key to `/browse/<KEY>`,
   * and `PublicConfig` is about hosts and polling. A site URL is not a secret —
   * the email and the token stay in the main process.
   */
  baseUrl: string | null;
  /** The site URL is set (a source may still be missing). */
  hasConfig: boolean;
  /** The account email the API token needs is set. */
  hasEmail: boolean;
  /** An encrypted token is stored. */
  hasToken: boolean;
  /** false when the OS keychain / safeStorage is unavailable (can't store a token). */
  encryptionAvailable: boolean;
}

/**
 * Outcome of the last Jira parent-enrichment pass, so the UI can explain why
 * parent grouping is empty instead of failing silently. Absent when Jira is off
 * or there were no issue keys to resolve.
 */
export interface JiraHealth {
  /** "ok" resolved ≥1 parent; "empty" the call succeeded but nothing resolved
   * (the account may not see the issues, or none are subtasks); "error" the call
   * failed; "auth" Jira or twg rejected the credentials — see `source`. */
  state: "ok" | "empty" | "error" | "auth";
  /** Failure detail for `state: "error"` / `"auth"`. */
  message?: string;
  /** Which source the pass used, or — for `auth` — which one was rejected. */
  source?: JiraSource;
  /** Diagnostics: issue keys queried and parents resolved this pass. */
  queried: number;
  resolved: number;
}

/** Sanitized config for the dashboard filters — host labels + repos only. */
export interface PublicConfig {
  pollIntervalSeconds: number;
  hosts: Array<{ label: string; repos: string[] }>;
  /**
   * Mirror of {@link Settings.trackComments} — the renderer needs it to drop the
   * comment-driven chip, badge and header stat, and it is not a secret.
   */
  trackComments: boolean;
  /** Mirror of `Settings.claude.enabled` — whether cards show the Claude button. */
  claudeEnabled: boolean;
  /** Whether Claude sessions open in Claude Desktop — the only place "Review all" can nest its sessions. */
  claudeDesktop: boolean;
  /** Whether the `codex` CLI is on the PATH — the menu offers "Review" with Codex only then. */
  codexAvailable: boolean;
  /** Mirror of {@link Settings.uiStyle} — the renderer switches its look on it. */
  uiStyle?: UiStyle;
  /** Mirror of {@link Settings.highlightDrafts} — whether draft cards get their hatch. */
  highlightDrafts: boolean;
}

/**
 * State of an individual reviewer on a PR. `dismissed`: their review (usually an
 * approval) was dismissed, typically by a push; `commented`: they only left
 * comments. Neither is a verdict — only `approved` / `changes_requested` are.
 */
export type ReviewerState = "approved" | "changes_requested" | "pending" | "dismissed" | "commented";

/** An individual reviewer and their current review state. */
export interface Reviewer {
  login: string;
  avatarUrl: string;
  reviewState: ReviewerState;
}

/**
 * A reviewer's latest approval whose text says more than a plain yes, not yet
 * marked read (👀) by the PR's author — one of `PullRequest.reviewFeedback`.
 */
export interface ReviewFeedback {
  /** The review's GraphQL node id — what a 👀 reaction goes on; null when the read didn't carry it. */
  reviewId: string | null;
  login: string;
  /** The review on GitHub. */
  url: string | null;
  submittedAt: string | null;
  /**
   * When its text was last written: its last edit, or its submission
   * (`reviewTextAt` in `github.ts`). "Mark as read" marks only the version the
   * card showed.
   */
  updatedAt: string | null;
  /** You put 👀 on it before its last edit: that 👀 counts for nothing, and is taken off before a new one. */
  ackBeforeEdit: boolean;
  /** The points its format lists (creatio-code-review's findings); empty for prose. */
  points: FeedbackPoint[];
  /** The text as GitHub shows it, cut short. */
  excerpt: string;
}

export interface FeedbackPoint {
  /** The severity the item names; "note" when it names none — still a point, never dropped. */
  severity: "blocker" | "major" | "minor" | "note";
  text: string;
  /** The `path:line` the item leads with (`<code>…</code>` or backticks), taken out of `text`; absent when it names none. */
  where?: string;
}

/** A single status/CI check on the PR's latest commit. */
export interface CheckItem {
  name: string;
  /** "check" — GitHub Actions/CheckRun; "status" — commit status (often Sonar etc.). */
  kind: "check" | "status";
  state: CheckState;
  url: string | null;
}

/** The pull-request model consumed by the UI. */
/**
 * GitHub's native PR stack (`PullRequest.stack` / `stackEntry`): an ordered
 * chain of PRs, each based on the one below it. GitHub merges only the bottom
 * one — every PR above it reports `mergeStateStatus: CLEAN` all the same, so
 * readiness has to be gated on `position` here rather than on GitHub's verdict.
 */
export interface PrStack {
  /** The stack's number within its repository (the "Stack #1623" GitHub shows). */
  number: number;
  /** 1 is the bottom — closest to the base branch, the only mergeable one. */
  position: number;
  /** How many PRs the stack holds, open ones included whether listed here or not. */
  size: number;
  /** The branch the stack's bottom PR targets — the row under the stack menu. */
  baseRefName: string;
  /** Every PR of the stack GitHub listed (first 10), bottom first. */
  entries: PrStackEntry[];
  /**
   * The open PR at the bottom of the stack — the one this PR waits for. Null on
   * the bottom PR itself, and when the stack's first page did not reach it.
   */
  bottom: { number: number; url: string } | null;
}

/** One PR of a stack, as the stack menu lists it. */
export interface PrStackEntry {
  position: number;
  number: number;
  title: string;
  url: string;
  /** GitHub's PR state: "OPEN" | "MERGED" | "CLOSED". */
  state: string;
}

export interface PullRequest {
  /** Global node id — a stable key across refreshes. */
  id: string;
  hostLabel: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  /** Name of the base branch this PR targets, e.g. "main" or "feature/x". */
  baseRefName: string;
  /**
   * true when the PR targets the repository's default branch (main/master/
   * trunk/…). false marks a stacked PR (based on another branch) — the card
   * shows a green umbrella for it.
   */
  baseIsDefaultBranch: boolean;
  /**
   * The native GitHub stack this PR belongs to, or null when it is in none —
   * including on a host whose GraphQL schema has no stacks yet.
   */
  stack: PrStack | null;
  /**
   * In a stack and not at its bottom: GitHub refuses to merge it until the PRs
   * below it are merged, whatever its own reviews and checks say.
   */
  blockedByStack: boolean;
  /**
   * PRs the description says to merge first ("Merge after #4620", "Depends on
   * owner/repo#12" — `parseDependencies` in `pr-dependency.ts`), open or not.
   * GitHub knows nothing of them and calls such a PR CLEAN.
   */
  dependsOn: PrRef[];
  /**
   * The ones of `dependsOn` still open (`resolveDependencies` in `github.ts`;
   * a failed read counts them open). While any is, `canBeMerged` is false.
   */
  waitsForPrs: PrRef[];
  /**
   * The description's own "Do not merge … before/until …", less those opening
   * words; "" for a bare "Do not merge", null for none (`parseMergeHold` in
   * `pr-dependency.ts`). While it stands, `canBeMerged` is false.
   */
  mergeHold: string | null;
  /** The PRs that sentence names, open or not. */
  mergeHoldPrs: PrRef[];
  /**
   * What was read of the PRs in `waitsForPrs` and `mergeHoldPrs` the searches
   * did not list (merged, or not yours) — for their preview. Absent: none read.
   */
  blockerPrs?: BlockerPr[];
  /**
   * Branch protection still demands a review the PR does not have yet — most
   * often a code owner's approval, or more approvals than it got. GitHub says
   * so with `reviewDecision: REVIEW_REQUIRED` together with
   * `mergeStateStatus: BLOCKED`; an approval from someone who does not satisfy
   * the rule leaves both as they are, so `hasHumanApproval` alone cannot tell.
   * `REVIEW_REQUIRED` without `BLOCKED` does not count: nothing gates the merge.
   * Without any human approval it stays false — such a PR is simply awaiting
   * review, and the card keeps its plain "Review required" pill.
   */
  requiredReviewPending: boolean;
  author: { login: string; avatarUrl: string } | null;
  createdAt: string;
  updatedAt: string;
  /** ISO time the latest commit was pushed — the basis for new-push detection. */
  lastCommitPushedAt: string | null;
  /** Name of the head branch, e.g. "feature/ENG-93374-foo" — used as a fallback issue-key source. */
  headRefName: string;
  /**
   * Oid of the head commit, or null when GitHub listed none. The PR agent keys
   * its ledger on it and merges with `--match-head-commit` against it, so a push
   * between the offer and the click is refused by GitHub itself.
   */
  headOid: string | null;
  /** Lines added and removed and files touched — the agent's "big PR" limit reads these. */
  additions: number;
  deletions: number;
  changedFiles: number;
  /**
   * The repository's merge methods: the one GitHub suggests to this viewer and
   * the ones the repository allows (rulesets are not reflected here — a merge
   * they refuse is reported as GitHub's answer).
   */
  mergeMethods: { suggested: MergeMethod | null; allowed: MergeMethod[] };
  /** The head branch lives in a fork: the PR agent never pushes to it. */
  isCrossRepository: boolean;
  /** Repository (owner/name) that owns the head branch of a fork PR, when visible to GitHub. */
  headRepository?: string;
  /** The latest thread comment by the PR's author, when a thread ends with one (any thread). */
  authorRepliedAt: string | null;
  /** The latest comment by someone else that ends an unresolved thread. */
  reviewerRepliedAt: string | null;
  /**
   * When a review was last asked for on this PR, of anyone — a first request
   * or a re-request. The PR agent waits for a PR to settle after it.
   */
  reviewRequestedAt: string | null;
  /**
   * A review is asked of you by name (`review-requested:@me`), as opposed to of
   * a team you are in — both give the `reviewer` role. The agent takes team
   * requests only when told to, so a busy team can't use up its daily limit.
   */
  requestedOfMe: boolean;
  /**
   * Teams of yours (`org/team` slugs) this PR's review was asked of. GitHub
   * drops a team's request once any member reviews, so the poller remembers
   * each one until the PR closes (`TeamRequestMemory`): such a PR stays listed
   * under the `Team` role segment — with no role of its own when nothing else
   * brought it in. Empty for Upsource reviews.
   */
  teamRequests: string[];
  /**
   * Issue-tracker key parsed from the title (falling back to the head branch),
   * e.g. "ENG-93374", or null when none is found. Used to group related PRs.
   */
  issueKey: string | null;
  /**
   * Summary (title) of {@link issueKey} as Jira has it — what the "group by
   * issue" heading shows next to the key, so a cluster reads as the work it is
   * rather than as a number. Null when Jira isn't configured, the key is unknown
   * to it, or resolution failed; the heading then falls back to the bare key.
   * Set by the poller's Jira enricher, not by `github.ts`.
   */
  issueSummary: string | null;
  /** Jira's status name of {@link issueKey} ("Code Review"), shown on its task block. */
  issueStatus?: string | null;
  /**
   * Parent issue key resolved from Jira for this PR's {@link issueKey}, e.g. the
   * task "ENG-93367" that "ENG-93374" is a subtask of — null when Jira isn't
   * configured, the key has no parent, or resolution failed. Set by the poller's
   * parent enricher, not by `github.ts`.
   */
  parentKey: string | null;
  /** Summary (title) of {@link parentKey}, for the group heading. */
  parentSummary: string | null;
  /**
   * The parent of {@link parentKey} when this PR's issue is a subtask — the epic
   * above its task (ENG-104627 → ENG-103702 → ENG-102776). Without it a subtask
   * whose task has no PR of its own clusters under the task and never joins
   * the PRs of the epic's other tasks. Null for a task or epic PR, or when Jira
   * resolved none.
   */
  grandparentKey: string | null;
  /** Summary (title) of {@link grandparentKey}, for the group heading. */
  grandparentSummary: string | null;
  reviewDecision: ReviewDecision;
  /** The current user's roles on this PR (author / reviewer / reviewed). */
  roles: PrRole[];
  /**
   * true when the current user has already submitted an opinionated review
   * (approve / request-changes) on this PR. Note: GitHub clears the `reviewer`
   * role once you review, so this is how a reviewed PR is still recognized as
   * "mine" for the returned-to-me signal. Unlike the `reviewed` role — which is
   * why the PR is on the dashboard at all — this keys off the reviews carried on
   * the PR itself, so it is also true for a PR fetched as a re-request.
   */
  viewerHasReviewed: boolean;
  /**
   * true when the current user's latest opinionated review is an approval.
   * Narrower than {@link viewerHasReviewed}, which is equally true after a
   * change request, and unrelated to {@link hasHumanApproval}, which is about
   * anyone. Backs the "Hide my approvals" filter: from your side such a PR is
   * done. Falls back to false on its own when a later review of yours
   * supersedes it, or when branch protection dismisses the approval on a push.
   */
  viewerApproved: boolean;
  /**
   * When the current user submitted their latest opinionated review, or null if
   * they never did (including the common "Comment"-only review — see
   * {@link viewerHasReviewed}).
   *
   * Read by `returnedToMe` in `state.ts` to reject a push you have ALREADY
   * reviewed: that flag otherwise compares the push only against the stored
   * snapshot, which goes stale while the app isn't polling, so a push that
   * landed *before* your review still read as "back in your court" and latched
   * the card into Need attention until you opened it.
   */
  viewerReviewedAt: string | null;
  /**
   * true when your latest opinionated review was submitted on the PR's current
   * head commit (matched by oid). Then no push is newer than your review, and
   * `returnedToMe` and `myReReviewDue` ignore the date comparison: the date of
   * the head commit falls back to `committedDate`, which can be later than the
   * review on that same commit.
   */
  viewerReviewedHead: boolean;
  /**
   * The commit your latest opinionated review was submitted on, or null. The PR
   * agent checks a new head against it: the same change on a new base (a stack
   * GitHub rebased after a lower layer merged, the base merged in) needs no
   * re-review.
   */
  viewerReviewedOid: string | null;
  /**
   * true when YOUR change request still stands and the author has since acted
   * (pushed a new commit, or replied and left nothing unresolved) — the merge is
   * blocked on your re-review and GitHub will not ask you for it, because
   * submitting a review cleared the request.
   *
   * The mirror of {@link viewerApproved}, and deliberately a STATE rather than a
   * diff: unlike `returnedToMe` it is computed at fetch time from the PR alone
   * and never consults the seen-snapshot, so opening the card cannot clear it.
   * It stays true until you actually re-review — a plain "Comment" review does
   * NOT clear it, since your change request goes on blocking the merge.
   *
   * Shares the `latestOpinionatedReviews(first: 15)` cap with its siblings, but
   * note the failure direction is the opposite of `viewerApproved`'s: past 15
   * distinct opinionated reviewers your own node can fall off the page, this
   * reads false and the PR goes quiet — losing work rather than failing safe.
   */
  myReReviewDue: boolean;
  /**
   * true when nobody has submitted an opinionated review yet — the "nobody has
   * looked at it" pile. Keys off opinionated reviews (approve / request-changes);
   * a plain "Comment" review does not clear it.
   */
  hasNoReviews: boolean;
  /**
   * true when the PR has been open at least `staleAfterDays` (the setting) —
   * the "Stale" chip and, on your own PR, the close action. Set by the poller,
   * not by `github.ts`, because the threshold is a setting.
   */
  isStale: boolean;

  /** Number of unresolved review threads — "comments to fix". */
  unresolvedThreads: number;
  /**
   * Number of unresolved review threads whose latest comment is NOT by the PR
   * author — i.e. someone left a comment and the author hasn't replied. This is
   * the "comments without an answer" signal: narrower than `unresolvedThreads`
   * (it excludes threads where the author already replied but didn't resolve,
   * and threads the author opened that are now waiting on a reviewer).
   */
  unaddressedThreads: number;
  /** Total number of comments (issue + inline) — basis for new-comment detection. */
  totalComments: number;

  /** All checks (deduplicated by name, worst state wins). */
  checks: CheckItem[];
  /** Subset of checks in the failure state. */
  failingChecks: CheckItem[];
  /** Subset of checks in the pending state. */
  pendingChecks: CheckItem[];
  /** Aggregated CI state (from statusCheckRollup, falling back to checks). */
  ciState: CheckState;

  /** Individual reviewers with their current review state. */
  reviewers: Reviewer[];

  /** A reviewer's review is still pending (GitHub's "yellow dots"). */
  awaitingReview: boolean;
  /**
   * A reviewer requested changes and has NOT been re-requested — i.e. the ball
   * is in the author's court. If the change-requester was re-requested, this is
   * false (we're waiting on them again, not on the author).
   */
  hasUnaddressedChangeRequest: boolean;
  /**
   * The reviewers to ask again: every change request above has been answered —
   * a new head or a reply of the author's since it, and no thread waiting for
   * the author — and only the review request is missing. Absent while any of
   * them is unanswered, or is a bot's (GitHub refuses to request many of them).
   */
  answeredChangeRequests?: string[];
  /**
   * A reviewer (human or bot) left a comment the author has not answered — at
   * least one unresolved review thread whose latest comment is not by the
   * author. Marks the PR as needing the author's action even when the review
   * was a plain "Comment" (not a formal "Request changes") and CI is green —
   * the case the change-request/CI signals miss. Author-only on the card.
   */
  hasUnaddressedComments: boolean;
  /** Human approval body beyond a plain acknowledgement. Conservative intent
   * check (`readApproval` in `approval-feedback.ts`: the app's own and
   * creatio-code-review's approvals are read by their format, other prose is
   * feedback); cleared by author EYES on that review after its last edit, or the
   * reviewer's later clean approval. Never cleared by a push,
   * author reply, marking seen, re-request or disabling comment tracking. */
  hasUnaddressedReviewFeedback: boolean;
  /**
   * The approvals behind `hasUnaddressedReviewFeedback`, one per reviewer —
   * what the Board's "Approved with feedback" card shows and where "Mark as
   * read" puts its 👀. Optional: reviews from Upsource and older fixtures have none.
   */
  reviewFeedback?: ReviewFeedback[];
  /**
   * Approvals from creatio-code-review whose points are all Minors or Nits
   * (`minorOnly` in `readApproval`): they hold nothing — the Merge card shows
   * them as notes. Absent when there are none.
   */
  reviewNotes?: ReviewFeedback[];
  /**
   * At least one non-bot reviewer's latest review is an approval. This is what
   * marks a PR "good to go" — a single human approve is enough, independent of
   * the host's branch-protection `reviewDecision` (which stays null/REVIEW_REQUIRED
   * on repos without required-review rules, even when someone has approved).
   */
  hasHumanApproval: boolean;

  /**
   * GitHub reports a real merge conflict (`mergeable === "CONFLICTING"`) — the
   * branch cannot merge until the author integrates the base. Only the hard
   * CONFLICTING verdict counts; the transient UNKNOWN that GitHub returns right
   * after a push (while it recomputes mergeability) stays false, so a freshly
   * pushed PR is not flagged as conflicting until GitHub settles. Author-only
   * signal on the card: only the author can resolve their own conflict.
   */
  hasConflicts: boolean;
  /** Required base update: strictly GitHub mergeStateStatus === BEHIND. */
  isBehindBase: boolean;

  /**
   * Roll-up flag: the PR is ready to merge. Composite of GitHub's mergeable
   * signal plus the dashboard's own readiness checks — true when the PR is not a
   * draft, has no merge conflicts (GitHub `mergeable === "MERGEABLE"`), has at
   * least one human approval, has no unaddressed change request, and CI is not
   * failing or still running. GitHub computes `mergeable` asynchronously and may
   * report UNKNOWN right after a push; while it is UNKNOWN this stays false and
   * flips true on a later poll once GitHub settles. Never true while
   * `blockedByStack`: GitHub reports such a PR CLEAN yet refuses to merge it.
   * Never true while `requiredReviewPending` either.
   */
  canBeMerged: boolean;

  /** true if new comments/activity appeared since the last time it was viewed. */
  hasNewActivity: boolean;
  /**
   * true when a PR you've already engaged with (reviewed, or opened from the
   * dashboard) got new comments OR new commits pushed since you last saw it —
   * i.e. the ball is back in your court to re-review. Author's own pushes don't
   * count (never set on a PR you authored). Set in `state.ts`.
   */
  returnedToMe: boolean;
  /** ISO time of the last "mark seen", if any. */
  lastSeenAt: string | null;
  /** Roll-up flag: something needs attention (failing CI / new activity / changes requested). */
  needsAttention: boolean;
  /**
   * true if the user has ignored this PR. Ignored PRs are hidden from the
   * dashboard and excluded from counts, surfacing only when the
   * "Ignored" filter is on. Persisted across relaunches — see `ignored.ts`.
   */
  isIgnored: boolean;
  /**
   * Where the item comes from. Absent means GitHub. An Upsource review is
   * listed, grouped, filtered and sorted like a PR, but GitHub-only parts — CI,
   * merging, stacks, the Claude button and the PR agent — never apply to it:
   * its GitHub fields hold neutral values (`shared/upsource.ts`), and what the
   * card shows comes from {@link upsource}.
   */
  source?: PrSource;
  /** The review as Upsource reports it; set only when {@link source} is "upsource". */
  upsource?: UpsourceReviewInfo;
}

export type PrSource = "github" | "upsource";

/** A review participant's progress, as Upsource names it. */
export type UpsourceParticipantState = "unread" | "read" | "accepted" | "rejected";

/** One participant of an Upsource review. */
export interface UpsourceParticipant {
  name: string;
  login: string;
  /** Hub avatar URL; empty when Upsource named none. */
  avatarUrl: string;
  role: "author" | "reviewer" | "watcher";
  state: UpsourceParticipantState;
}

/** What the Upsource card shows beyond the shared PR fields. */
export interface UpsourceReviewInfo {
  projectId: string;
  /** "CR-1795". */
  reviewId: string;
  /** Your role on the review; a watcher only is never listed. */
  myRole: "author" | "reviewer";
  /** Your own progress on it. */
  myState: UpsourceParticipantState;
  /** Reviewers who accepted, out of {@link reviewersCount}. */
  accepted: number;
  reviewersCount: number;
  /** A reviewer raised a concern (rejected). */
  hasConcern: boolean;
  /** Discussions on the review, and how many are unresolved. */
  discussions: number;
  unresolved: number;
  /** Due date (ISO), or null when the review has none. */
  deadline: string | null;
  /** Upsource marks the review unread for you. */
  isUnread: boolean;
  /** Every reviewer accepted: the author can close it. */
  isReadyToClose: boolean;
  /** Reviewers first, the author left out. */
  participants: UpsourceParticipant[];
}

/** Upsource setup state for the Settings screen. */
export interface UpsourceStatus {
  /** A server address is saved. */
  hasConfig: boolean;
  baseUrl: string | null;
  hasToken: boolean;
  encryptionAvailable: boolean;
}

/** A fetch error for a specific host. */
export interface HostError {
  hostLabel: string;
  message: string;
  /**
   * Set when the host refused for a spent GraphQL budget rather than failed:
   * when the budget refills (ISO), or "" when the response named no time. The
   * renderer shows it as a wait with cached data, not as a failure.
   */
  rateLimitedUntil?: string;
}

/** GraphQL rate-limit info at request time. */
export interface RateLimitInfo {
  hostLabel: string;
  remaining: number;
  cost: number;
  resetAt: string;
  /** The hourly budget (5000 on github.com); absent on readings that did not report it. */
  limit?: number;
  /** When this host's data was last actually fetched from the network (set by the poller). */
  fetchedAt?: string;
}

/** The full dashboard snapshot. */
export interface DashboardResponse {
  pullRequests: PullRequest[];
  errors: HostError[];
  rateLimits: RateLimitInfo[];
  fetchedAt: string;
  /** Running app version (app.getVersion()) — for display/diagnostics. */
  version: string;
  /** Health of the last Jira parent-enrichment pass (absent when Jira is off). */
  jiraHealth?: JiraHealth;
  /** PRs that name a listed task in their title, listed ones included (`main/task-prs.ts`). */
  taskPrs?: TaskPr[];
}

/** One PR of a Jira task, merged or open, as the task blocks name it. */
export interface TaskPr {
  id: string;
  issueKey: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  merged: boolean;
  /** Your latest review approved it. */
  viewerApproved: boolean;
}

/** Data for marking a PR as seen (sent by the renderer from its own copy). */
export interface SeenInput {
  id: string;
  comments: number;
  updatedAt: string;
  /** The latest commit's push time at the moment of viewing (for new-push detection). */
  lastCommitPushedAt: string | null;
}

// --- IPC result shapes (cross the preload boundary) -------------------------

/** Result of `getDashboard` / `refresh`. */
export type DashboardResult =
  | { ok: true; snapshot: DashboardResponse }
  | { ok: false; kind: "config" | "transient"; error: string };

/** Result of `getConfig`. */
export type ConfigResult =
  | { ok: true; config: PublicConfig }
  | { ok: false; error: string };

/** Result of `saveSettings`. `warning` carries a preference that was saved
 *  but could not take effect (today: close-to-tray with no usable tray). */
/**
 * The publish wrapper's allow rule in the user's Claude Code settings
 * (`main/claude-allow-rule.ts`). `unavailable`: no folder can hold the
 * wrapper, so there is no rule; `invalid`: the file can't be read or isn't the
 * JSON object Claude Code expects, and `error` says why — the app then leaves
 * it as it is.
 */
export interface PublishAllowRuleStatus {
  rule: string | null;
  file: string;
  state: "present" | "absent" | "invalid" | "unavailable";
  error?: string;
}

export type SaveSettingsResult = { ok: true; warning?: string } | { ok: false; error: string };

/** Result of `launchClaude`: what was started and where, or why not. */
export type ClaudeLaunchResult =
  | { ok: true; kind: "drive" | "review" | "codexReview" | "close" | "explain" | "explainVisual" | "open"; dir: string }
  | {
      ok: false;
      error: string;
      /**
       * On "no checkout" when the app can clone the repository: where it
       * would go. Asking again with `clone` clones it there first, then
       * starts the session.
       */
      clone?: { repo: string; dir: string };
    };

/** Result of `launchClaudeGroup`: how many PRs went in and where it runs, or why not. */
export type ClaudeGroupLaunchResult = { ok: true; count: number; dir: string } | { ok: false; error: string };

/**
 * A Claude Code session running on this machine, as its registry file
 * (`~/.claude/sessions/<pid>.json`) and transcript describe it — the input the
 * cards match against to show which PR has a live session. Built in
 * `main/claude-sessions.ts`, matched in `shared/claude-sessions.ts`.
 */
export interface ClaudeSessionInfo {
  /** Claude Code's session id — the transcript's file name. */
  id: string;
  /** The session's title (the Desktop sidebar's, or a derived one for the CLI). */
  name: string;
  /**
   * `busy` — working on a turn; `waiting` — asked the user something; `idle` —
   * the turn ended; `paused` — a Claude Desktop session whose process Desktop
   * stopped without archiving it (opening it resumes it).
   */
  status: "busy" | "waiting" | "idle" | "paused";
  /** What it waits for, when `status` is `waiting` (e.g. "input needed"). */
  waitingFor?: string;
  /**
   * Desktop stopped its process without archiving it: every `paused` one, and
   * a `waiting` one whose question Desktop holds after pausing it.
   */
  stopped?: true;
  /**
   * Where it runs, which decides what "switch to it" opens: a Claude Desktop
   * session, a terminal tab, or a process with no window (`claude -p`, the SDK).
   */
  where: "desktop" | "terminal" | "background";
  /** `host/owner/repo/pull/N` of every PR link the user sent it. */
  prKeys: string[];
  /** The group headings whose "Explain all" or "Review all" started it: kind and Jira key. */
  groups?: Array<{ kind: "explain" | "review"; key: string }>;
  /** `host/owner/repo` of each git remote of its working folder. */
  repoKeys: string[];
  /** The branch checked out in its working folder; null when detached or not a git folder. */
  branch: string | null;
  /** Epoch ms of a paused session's last activity — the most recent of several goes first. */
  lastActivityAt?: number;
  /**
   * A scheduled task's run (a routine). Its `prKeys` are the PRs a subagent of
   * it works on right now, and it is `busy` while one does, even when the run
   * itself sits idle waiting for them.
   */
  routine?: boolean;
}

/** Result of `focusClaudeSession`. */
export type FocusClaudeSessionResult = { ok: true } | { ok: false; error: string };

// --- The PR agent, as main shows it to the renderer -------------------------

/**
 * What the agent does with a PR: review it, brief it, offer to merge it (no
 * run — a button), or the Jira dry run after you merged one. Re-review and
 * drive land in a later stage.
 */
export type AgentScenario = "review" | "brief" | "rereview" | "drive" | "merge" | "afterMerge" | "reapprove" | "reask";

export type AgentItemState = "queued" | "working" | "needsYou" | "done" | "error";

/** What a run's drawing step left: the diagrams, or the comment that already had one, or why none. */
export interface AgentItemDiagrams {
  /** Passed the guard (`cleanDiagrams`) and, once `checked`, rendered in the app's own mermaid. */
  list: import("./agent-diagrams").AgentDiagram[];
  /** Checked in the renderer (a flowchart can't be parsed without a DOM). None is posted unchecked. */
  checked: boolean;
  /** The PR has a comment with a Mermaid diagram already — nothing drawn, its link instead. */
  existingUrl?: string;
  /** Why none was drawn or some were dropped, in a line. */
  note?: string;
}

/** One thing the agent did or is doing on a PR — persisted in userData/agent/state.json. */
export interface AgentItem {
  runId: string;
  key: string;
  prId: string;
  prNumber: number;
  repo: string;
  url: string;
  title: string;
  hostLabel: string;
  scenario: AgentScenario;
  mode: "shadow" | "on";
  state: AgentItemState;
  /** One line: what it is doing, or why it stopped. */
  headline: string;
  queuedAt: string;
  startedAt?: string;
  /** When this item's session first started; an answer or a resume restamps `startedAt`, never this. Reply dedup counts from it. */
  firstStartedAt?: string;
  finishedAt?: string;
  sessionId?: string;
  worktree?: string;
  checkout?: string;
  /** The review it would post (shadow) or the brief — the session's final message, without its result block. */
  output?: string;
  /** What the final message means for you: one sentence, its questions to you, its findings (`shared/agent-result.ts`). */
  result?: import("./agent-result").RunResultCard;
  /** Your answer to its question, queued: the next run continues the session with it. */
  answer?: string;
  /**
   * The run in flight goes on with your answer: a new head doesn't stop it
   * (`stopMovedRuns`). On disk so a run a restart left running keeps it when
   * it is taken up again (`reattach`); cleared at the run's end.
   */
  answeredRun?: boolean;
  /**
   * The run in flight is paused, and by whom: "agent" by pausing the whole
   * agent — resuming the agent resumes it — "you" by its own Pause, which
   * stays until you resume it. On disk so a run a restart left running comes
   * back paused the same way (`reattach`); cleared on resume and at the run's end.
   */
  pausedBy?: "you" | "agent";
  /**
   * An older release's brief questions for the author, which went into the
   * review's prompt. No longer read: they had the review session check the
   * code itself beside its workflow. Kept so a state.json that has it loads.
   */
  carry?: string[];
  /** A brief an older release wrote, kept on the card of the review that replaced it — the brief itself closes once the review is queued. */
  brief?: string;
  /**
   * A failed run the agent planned itself: when it tries it once more on its
   * own, while the PR still wants it. Cleared once that try is queued or the
   * PR no longer wants it.
   */
  retryAt?: string;
  /** The failed run this one tries again, by its runId — a run that is a try again is not tried a third time. */
  retryOf?: string;
  /**
   * A failed review whose agents, on a model lighter than Opus (Sonnet or
   * Haiku), did not read the whole change (`WorkflowStop.coverage`): its try by
   * itself goes on Opus, and its card offers "Try again on Opus" beside Try again.
   */
  lightUnread?: true;
  /**
   * This run is on Opus, its review's agents too, whatever Settings › Agent
   * says: the try after a `lightUnread` failure, or your "Try again on Opus".
   * A run cut short keeps it; Try again and a new head go by Settings.
   */
  onOpus?: true;
  /** This run asked for Sonnet agents (`sonnetReviewers`, `sonnetSmallPrs`): on disk, since its end may be read after a restart or a change of Settings. */
  onSonnet?: true;
  /**
   * You let it clone the PR's repository ("Clone and review"): it had no
   * checkout, and Settings › Agent doesn't let the agent clone by itself. The
   * clone is the agent's own and stays, so later runs there need no new yes.
   */
  clone?: true;
  /**
   * A drive on an approval's feedback: the approvals the card showed when you
   * asked (review id and version). Its rules name only those that still read
   * the same — feedback that came or changed after your click is not its work.
   * Run again and a recovered run keep the list.
   */
  feedbackShown?: Array<{ reviewId: string | null; updatedAt: string | null }>;
  /**
   * A drive's result from before the app last started: what it would push
   * and its session going on with your answer are checked against what the
   * app took in memory before the session, which a restart drops — so it can
   * only be run again (or continued in your terminal).
   */
  needsRerun?: boolean;
  /**
   * A drive's worktree holds work that is not on the PR and the app couldn't
   * read it as a result (`reason`): commits a session made after a restart,
   * or a git that changed under it. `ahead` is what `git rev-list` counted on
   * top of the PR's head (null: not even that). Its card names the folder,
   * never says "nothing to push", and holds its replies back — they may cite
   * those commits. `kept`: the card was closed, and the worktree (and run
   * folder) stayed for the work in it; `ref` keeps the commits reachable too.
   */
  localWork?: { worktree: string; ahead: number | null; dirty: boolean; reason: string; kept?: boolean; ref?: string };
  /** The plan (by its fingerprint) whose replies cite commits not on the PR, warned about once: Send again posts them. */
  shaWarned?: string;
  /** Run again was refused once for commits in the worktree that are not on the PR: pressed again, it runs. */
  rerunWarned?: boolean;
  /** Your choice on each thread the author pushed back on (by its first comment's id): keep your comment, or drop it. */
  disputes?: Record<string, "keep" | "drop">;
  error?: string;
  /**
   * The app closed while it ran. It goes on by itself at the next start: the
   * same session where its folder is still there, else (and always for a
   * drive) a new run.
   */
  interrupted?: boolean;
  /**
   * Interrupted because Claude's usage limit refused it mid-way: not the PR's
   * failure. It goes back in line at once, held there until the limit resets
   * (or your Try now), and goes on like an interrupted run. `"signIn"`:
   * Claude Code was signed out (`signedOutFromText`) — held the same way, but
   * its session goes on with the plain resume prompt, since nothing ran.
   */
  usageRefused?: true | "signIn";
  /**
   * How many runs of it in a row ended with their process cut short (Ctrl+C,
   * a shutdown, a workflow still running). Each goes on by itself like an
   * interrupted run, up to a cap; a run that ends any other way clears it.
   */
  cuts?: number;
  /**
   * Queued to go on after Claude's usage limit refused it (`usageRefused`,
   * cleared at the requeue): its session is told to take its review workflow
   * up from the workflow's own cache (`resumeFromRunId`) rather than run every
   * agent again — starting over lost ~$87 of work on 2026-11-25. Cleared when
   * the run starts.
   */
  afterLimit?: true;
  /** Diagrams of the change, drawn after the run (Settings › Agent › Diagrams). */
  diagrams?: AgentItemDiagrams;
  /**
   * Re-approve / re-ask: the approvals a base-only push dismissed — whose, and
   * the head they were given on. The PR's own changes are the same at both.
   */
  reapproval?: { logins: string[]; oldHead: string };
  /** The next run continues `sessionId` instead of starting a session: after a restart, or with your answer. */
  resumeSession?: boolean;
  /**
   * "Open in Claude" continued its session in your terminal: the app follows
   * that session's transcript (in `cwd`'s Claude Code project folder) and puts
   * the result of each turn it ends with a new prd-result block on this card —
   * since: when you continued it; seen: the last final message taken (by its
   * line's uuid). Dropped once the card leaves Your move.
   */
  follow?: { since: string; cwd: string; seen?: string };
  /**
   * Your place for it in the queue (dragged, or "Run next"): lower runs first.
   * Unset, it queues by the time it was queued.
   */
  rank?: number;
  /**
   * What a review prepared to post — captured by the app's publish wrapper,
   * posted by the app (`main/agent/publish.ts`). Absent when it prepared
   * nothing, or ran as a plain dry run.
   */
  plan?: import("./agent-publish").PublishSummary;
  /** The review run's own folder (wrapper, payloads, plan, publish progress). */
  runFolder?: string;
  /** The fingerprint of the plan file `plan` was read from: Publish posts only while the file still matches it. */
  planHash?: string;
  /** The plan changed in the session after you first saw it ("Edit first"): its Publish isn't "accepted unchanged". */
  planEdited?: boolean;
  /** The plan is on GitHub. */
  published?: boolean;
  /**
   * The verdict the review would have posted, sent as a comment instead
   * because its automatic opt-in is off (Settings › Integrations › Claude).
   * The verdict is then yours: the Board offers it (`heldVerdictRun`).
   */
  verdictHeld?: "APPROVE" | "REQUEST_CHANGES";
  /** A merge offer: the methods the repository allows and the one the button uses. */
  mergeMethods?: { suggested: MergeMethod | null; allowed: MergeMethod[] };
  mergeMethod?: MergeMethod;
  /**
   * A drive run's commits on top of the head it started from (`base`), as the
   * app read them from its worktree — what the Push button would send.
   */
  drive?: AgentDriveResult;
  /** The drive's commits are on the PR's branch. */
  pushed?: boolean;
  /** A drive: what it was queued for — "ci", "conflicts", "comments". */
  reasons?: string[];
  /**
   * A re-review over your threads only: its head had a full review or
   * re-review already, so the skill runs with `rereview: "threads-only"` —
   * your open threads checked against the author's answers, none of its
   * reviewers. The agent plans it itself; one you ask for is always full.
   */
  threadsOnly?: true;
  /**
   * Taken up again after the app closed under a run the agent started on its
   * own (`recoverInterrupted`). It goes through the asked path, so its key
   * ends in `|asked`, yet nobody asked: a later restart must not read it as
   * your ask either.
   */
  notAsked?: true;
  /**
   * A drive: where its push goes and what git looked like before the session
   * — the remote URL then (not a remote name the session could repoint), and
   * a fingerprint of the repository's git config and hooks and your global
   * git config. A push goes out only while the fingerprint still matches.
   */
  pushTo?: {
    url: string;
    commonDir: string;
    worktreeGitDir: string | null;
    fingerprint: string;
    sshSnapshot?: string;
    /**
     * Rebuilt after a restart from the clone and the worktree as they are now
     * (`recoverPushTo`), not taken before the session: the fingerprint vouches
     * only from then on. Such a drive is never pushed without your click.
     */
    recovered?: boolean;
  };
}

export interface AgentDriveResult {
  /** The PR's head the run started from: a push goes out only while it is still the head. */
  base: string;
  /** The commit the drive ended at — what you were shown, and the one commit a Push sends. */
  head: string;
  /** What it was driven for: "ci", "conflicts", "comments". */
  reasons: string[];
  /** Oldest first. */
  commits: Array<{ oid: string; subject: string }>;
  /** `git diff --stat`, and the patch itself (cut at 100 kB). */
  stat: string;
  patch: string;
}

/** A run in flight: its plan and live line (see agent-stream.ts), the last few things it did. */
export interface AgentRunState {
  runId: string;
  progress: import("./agent-stream").RunProgress;
  recent: Array<{ at: string; text: string }>;
  paused: boolean;
}

export interface AgentState {
  enabled: boolean;
  items: AgentItem[];
  running: AgentRunState[];
  /** Why each PR on the dashboard is idle, by PR id. */
  idle: Record<string, string>;
  /**
   * When each PR the agent waits on to settle starts by itself (ISO), by PR
   * id — the countdown on its Board card. Only PRs whose `idle` reason is
   * still the settling one.
   */
  settling?: Record<string, string>;
  /**
   * Each PR's head commit now, by PR id — what tells a result the PR moved
   * past (`staleRun`) where no PR is at hand: the chip, the tray, the popover.
   */
  heads?: Record<string, string>;
  runsToday: number;
  perDay: number;
  parallel: number;
  /** Set while Claude's usage — its limit, or the agent's cap on it — holds new runs back. */
  heldUntil: string | null;
  /** Why, in words: "Claude's session limit reached", "Claude's weekly usage at 82% (agent cap 80%)". */
  heldWhy?: string | null;
  /** What the runs finished today cost at API prices, and the day's budget (0: none) — `limits.costPerDay`. */
  costToday?: number;
  costPerDay?: number;
  /** The companion settings, so the header shows the chip only when wanted. */
  headerChip: boolean;
  /** …and the tray its status line and Pause item. */
  trayState: boolean;
  /**
   * Paused as a whole (Board, companion, tray): nothing new starts, runs in
   * flight are paused, and nothing is posted or pushed on its own.
   */
  paused: boolean;
  /** Inside quiet hours: the local clock they end at ("08:00"). Only runs you ask for start meanwhile. */
  quietUntil: string | null;
  /** Shadow reviews you published exactly as prepared — the count behind the Shadow → On hint. */
  acceptedUnchanged: number;
  /** Reviews are in Shadow and you've published enough of them unchanged to consider On. */
  suggestOn: boolean;
  /**
   * Your PRs an SDLC orchestrator run drives, by PR id: its Jira key and the
   * stage it is at — the badge their cards wear instead of the agent's work.
   */
  orchestrated?: Record<string, { key: string; stage: string | null }>;
  /**
   * Your-turn cards you set aside with "Not now", by PR id, only while the
   * card shows what it showed then (`cardKey`): any change on the PR or its
   * run brings it back. Out of Your turn and out of every "ready for you" count.
   */
  setAside?: Record<string, string>;
  /**
   * The PRs (by id) whose repository has no checkout the agent may work in,
   * while Settings › Agent doesn't let it clone one by itself: every button on
   * their cards that starts a run asks for the clone too ("Clone and review").
   * Empty while that setting is on.
   */
  noCheckout?: string[];
  /**
   * The PRs (by id) a Claude session of yours holds now (`sessionsForPr` over
   * the plan's sessions), whatever their idle reason says: the plan names the
   * session only where it would have started a run, so a green PR of yours
   * read "waiting for reviewers" and its Board card offered the agent anyway.
   * Empty while the agent is off.
   */
  ownSession?: string[];
}

/** What the renderer may ask of the agent. It names a run or a PR by id — never a path or a command. */
export type AgentAction =
  | { type: "skip" | "continue" | "reviewAnyway" | "pause" | "resume" | "stop" | "takeOver" | "publish" | "push" | "reapprove"; runId: string }
  /** `opus`: a review its agents on Sonnet left unread, on Opus this time (`AgentItem.onOpus`). */
  | { type: "retry"; runId: string; opus?: true }

  // The whole agent — two members, so a check for both narrows the rest.
  | { type: "pauseAgent" }
  | { type: "resumeAgent" }
  /**
   * Your limit was raised or reset: stop waiting out Claude's usage limit
   * (`heldUntil`). One run goes first; a refusal brings the wait back.
   */
  | { type: "tryNow" }
  | { type: "hint"; runId: string; text: string }
  /** Your answer to a finished run's question: the same session goes on with it. */
  | { type: "answer"; runId: string; text: string }
  /** Keep your comment, or drop it, in a thread where the author pushed back — applied when the review is sent. */
  | { type: "dispute"; runId: string; replyTo: number; choice: "keep" | "drop" }
  | { type: "merge"; runId: string; method?: MergeMethod }
  /**
   * `before`: the queued run it goes in front of; null or absent, the end of the queue.
   * `clone`: you said yes to the agent cloning the PR's repository for it, when
   * it has no checkout and Settings › Agent doesn't let it clone by itself.
   * `feedback`: on your PR, the run works on the feedback in its approvals too
   * (the "Approved with feedback" card's button) — never asked by another button.
   */
  | { type: "enqueue"; prId: string; before?: string | null; clone?: true; feedback?: true }
  /** Your approval again, on a PR it already stands on, to answer a review request made after it. */
  | { type: "approveAgain"; prId: string }
  /** Asks the reviewers of your PR whose change requests you answered to look again (`PullRequest.answeredChangeRequests`). */
  | { type: "askReview"; prId: string }
  /** 👀 on the approvals of your PR whose text carries feedback (`PullRequest.reviewFeedback`): you read them. */
  | { type: "markFeedbackRead"; prId: string }
  /** Your approval of the PR, resting on the agent's review of its head that found nothing blocking (`approvableReview`). */
  | { type: "approve"; runId: string }
  /** Sets a Your-turn card aside until something on its PR changes; `bringBack` puts it back now. */
  | { type: "notNow"; prId: string }
  | { type: "bringBack"; prId: string }
  | { type: "moveQueued"; runId: string; before: string | null }
  /**
   * Starts this queued run now, while the agent is paused too: this one only,
   * past quiet hours, within the run, budget and usage limits; what it would
   * send by itself still waits for your Publish or Push while paused.
   */
  | { type: "startNow"; runId: string };

export type AgentActionResult = { ok: true } | { ok: false; error: string };

/** `gh` CLI availability + per-host authentication, for the settings UI. */
export interface GhStatus {
  /** Whether the `gh` CLI is installed and on PATH. */
  installed: boolean;
  hosts: Array<{ hostname: string; label: string; authenticated: boolean }>;
}

/**
 * A packaged (MSIX) app's private copy of the data folder, on Windows. A
 * process started from that app — Claude Desktop's terminal or a session —
 * reads and writes %APPDATA% through it, so settings changed there are not the
 * ones the Start menu shortcut, the login entry or an update's relaunch see.
 */
export interface DataCopy {
  /** The package's name, e.g. "Claude". */
  appName: string;
  /** The copy's folder under `%LOCALAPPDATA%\Packages\<package>\LocalCache\Roaming`. */
  dir: string;
  /** `inside`: this process reads its data through the copy (started from that app); `outside`: a copy it doesn't see. */
  where: "inside" | "outside";
  /** When the copy's settings.json last changed (ms since epoch). */
  changedAt: number;
}

/**
 * The bridge exposed on `window.api` by the preload script. Mirrors the IPC
 * handlers registered in the main process — the single source of truth for the
 * renderer↔main contract.
 */
export interface PrManagerApi {
  /** Cached snapshot for the initial paint (waits for the first poll tick). */
  getDashboard(): Promise<DashboardResult>;
  /** Force an immediate poll and return the fresh snapshot. */
  refresh(): Promise<DashboardResult>;
  /** Sanitized config (poll interval, host labels, repos) for the filter bar. */
  getConfig(): Promise<ConfigResult>;
  /** Mark PRs as seen (clears the NEW badge). */
  markSeen(items: SeenInput[]): Promise<void>;
  /** Ignore or un-ignore a PR (hides it from the dashboard when ignored). */
  setIgnored(id: string, ignored: boolean): Promise<void>;
  /** Open a URL in the system browser. */
  openExternal(url: string): Promise<void>;
  /** Read only the review and CI evidence for this GitHub PR's dashboard head. */
  getReviewReadiness(id: string): Promise<ReviewReadiness>;
  /** Full settings (with graphqlUrl) for the settings screen. */
  getSettings(): Promise<Settings>;
  /** Validate + persist settings; applies immediately. */
  saveSettings(settings: Settings): Promise<SaveSettingsResult>;
  /** Apply an appearance preference immediately and persist it. */
  setTheme(theme: ThemePreference): Promise<void>;
  /** Persist the look (one of {@link UI_STYLES}); no Save needed. */
  setUiStyle(style: UiStyle): Promise<void>;
  /** `gh` CLI install + auth status for the configured hosts. */
  getGhStatus(): Promise<GhStatus>;
  /**
   * Jira setup state for the settings UI and grouping. `cached` (the default)
   * answers at once, with the last known twg status or `checking`; `fresh` waits
   * for a new `twg whoami`.
   */
  getJiraStatus(mode?: JiraStatusMode): Promise<JiraStatus>;
  /**
   * Store (or clear, when given an empty string) the Jira API token, encrypted
   * via the OS keychain. Returns whether it was persisted.
   */
  setJiraToken(token: string): Promise<{ ok: boolean; error?: string }>;
  /** Upsource setup state for Settings. */
  getUpsourceStatus(): Promise<UpsourceStatus>;
  /**
   * Store (or clear, when given an empty string) the Upsource Hub token,
   * encrypted via the OS keychain. Returns whether it was persisted.
   */
  setUpsourceToken(token: string): Promise<{ ok: boolean; error?: string }>;
  /**
   * Opens a terminal running `twg login --force`: the sign-in is interactive
   * (site choice, browser consent), so the app can only start it, not finish it.
   */
  twgLogin(): Promise<{ ok: boolean; error?: string }>;
  /** The running app version. */
  getAppVersion(): Promise<string>;
  /**
   * Open a terminal in the PR's local checkout and start `claude` with the
   * prompt for the PR's state — or for `kind`, when the user picked an action
   * from the button's menu. Refused while the integration is off. Settings
   * pick Claude Desktop or a terminal; `inTerminal` ("Review in terminal" in
   * the menu) opens the default terminal even when they pick Claude Desktop.
   */
  launchClaude(
    prId: string,
    kind?: "drive" | "review" | "codexReview" | "close" | "explain" | "explainVisual" | "open",
    inTerminal?: boolean,
    /** Your yes to clone the repository first, after an answer that offered `clone`. */
    clone?: boolean,
  ): Promise<ClaudeLaunchResult>;
  /**
   * Start a group heading's Claude explain/review or Codex review. The Codex
   * parent delegates to one subagent per PR awaiting your review.
   * Only the kind, the Jira key and the PR ids cross over; main reads
   * the PRs from its own snapshot. Refused while the integration is off.
   */
  launchClaudeGroup(kind: GroupLaunchAction, groupKey: string, prIds: string[]): Promise<ClaudeGroupLaunchResult>;
  /** The Claude Code sessions running now; empty while the integration is off. */
  getClaudeSessions(): Promise<ClaudeSessionInfo[]>;
  /**
   * The allow rule a launched review session needs to submit its review through
   * PR Dashboard's publish wrapper — `Bash(<wrapper path> *)` — and whether the
   * user's Claude Code settings have it. Settings shows it for Claude Desktop
   * launches, whose link carries no permissions.
   */
  getPublishAllowRule(): Promise<PublishAllowRuleStatus>;
  /** Add that rule to the user's Claude Code settings now; no argument crosses over. */
  addPublishAllowRule(): Promise<PublishAllowRuleStatus>;
  /**
   * Bring a running session to the front: its Claude Desktop session, or the
   * terminal tab it runs in. Only the session id crosses over; main looks it up
   * in its own scan.
   */
  focusClaudeSession(sessionId: string): Promise<FocusClaudeSessionResult>;
  /** Subscribe to changes in the running sessions. Returns an unsubscribe function. */
  onClaudeSessions(listener: (sessions: ClaudeSessionInfo[]) => void): () => void;
  /** The PR agent's state, or null when there is no agent (fixture mode). */
  getAgentState(): Promise<AgentState | null>;
  /** Act on an agent run or hand a PR to the agent. */
  agentAction(action: AgentAction): Promise<AgentActionResult>;
  /** Shows the agent's log (userData/agent/log.jsonl) in the file manager. */
  revealAgentLog(): Promise<void>;
  /**
   * Main asks whether the agent's diagrams parse — a flowchart needs a DOM,
   * and the renderer is the only browser at hand. Returns an unsubscribe function.
   */
  onCheckDiagrams(listener: (request: { requestId: string; sources: string[] }) => void): () => void;
  /** The answer: one yes/no per source, in order. Nothing else crosses back. */
  diagramsChecked(requestId: string, results: boolean[]): Promise<void>;
  /** Subscribe to agent state pushes (sent only while the window is visible). */
  onAgentState(listener: (state: AgentState) => void): () => void;
  /** An agent notification was clicked: show the Board, where its decision waits. */
  /** A clicked agent notification: the Board, at the item it was about. */
  onAgentShowBoard(listener: (runId?: string) => void): () => void;
  /** The tray's "Show agent": open the agent's popover (the Board when the header chip is off). */
  onAgentOpenCompanion(listener: () => void): () => void;
  /** Copy text (e.g. a PR URL) to the system clipboard. */
  copyText(text: string): Promise<void>;
  /**
   * The current weather in the city from Settings. Main caches it (30 min, or
   * 5 min after a failure), so calling this often costs no request.
   */
  getWeather(): Promise<WeatherStatus>;
  /**
   * Settings › Header weather › "Use my location": asks the OS for the
   * location (main/locate.ts), saves it on success and answers with the
   * weather for it. Only ever on the user's click — nothing asks on its own.
   */
  locateForWeather(): Promise<WeatherLocateResult>;
  /** Drops the saved location. */
  forgetWeatherLocation(): Promise<WeatherStatus>;
  /**
   * The Jira task of a stale PR of yours and the transitions Jira offers on it,
   * for the close dialog. Only the PR id crosses over; the issue key is read
   * from main's own snapshot.
   */
  getStaleJiraTask(prId: string): Promise<{ ok: true; task: JiraTaskInfo } | { ok: false; error: string }>;
  /** Close a stale PR of yours and apply the chosen action to its Jira task. */
  closeStalePr(prId: string, options: CloseStaleOptions): Promise<CloseStaleResult>;
  /** Returns release info if a new version was installed since last ack, or null. */
  getWhatsNew(): Promise<{ version: string; url: string; highlightUntil: number } | null>;
  /**
   * A packaged app's copy of the data folder (Windows), found at start, or
   * null: see `main/data-copy.ts`. Main looks it up; the renderer sends nothing.
   */
  getDataCopy(): Promise<DataCopy | null>;
  /** Shows that copy's folder in Explorer — the one main found, never a path from the renderer. */
  showDataCopy(): Promise<void>;
  /** Acknowledges the current version (hides "What's new"). */
  dismissWhatsNew(): Promise<void>;
  /**
   * Whether this run shows the one-time "Try a new look" card: an update into
   * the styles, never a fresh install, until it is closed (shared/style-offer.ts).
   */
  getStyleOffer(): Promise<boolean>;
  /** Closes the style offer for good. */
  dismissStyleOffer(): Promise<void>;
  /** Subscribe to live snapshots. Returns an unsubscribe function. */
  onSnapshot(listener: (snapshot: DashboardResponse) => void): () => void;
  /**
   * Subscribe to "play a notification sound" pings from the main process. Sent
   * only when the user wants a sound but has native notifications off (when
   * native is on, the OS plays its own sound). Returns an unsubscribe function.
   */
  onNotifySound(listener: () => void): () => void;
  /** Subscribe to config-error messages. Returns an unsubscribe function. */
  onConfigError(listener: (message: string) => void): () => void;
  /** Subscribe to auto-update progress. Returns an unsubscribe function. */
  onUpdateStatus(listener: (status: UpdateStatus) => void): () => void;
  /**
   * Subscribe to the menu's "Settings" item (CmdOrCtrl+,). The accelerator lives
   * in the application menu (main process), so the renderer only learns about
   * it through this event. Returns an unsubscribe function.
   */
  onOpenSettings(listener: () => void): () => void;
  /**
   * Subscribe to the menu's "Refresh" item (CmdOrCtrl+R). The renderer runs its
   * own refresh so the loading state stays consistent with the header button.
   * F5 never comes through here — the renderer sees that key directly.
   * Returns an unsubscribe function.
   */
  onRefreshRequest(listener: () => void): () => void;
  /**
   * Subscribe to the menu's "Search" item (CmdOrCtrl+F): the renderer focuses
   * the search box of the screen on view. Returns an unsubscribe function.
   */
  onFindRequest(listener: () => void): () => void;
  /**
   * Subscribe to the menu's display variants (CmdOrCtrl+1…4). The renderer owns
   * the mode, so it answers with `reportViewMode`. Returns an unsubscribe function.
   */
  onViewModeRequest(listener: (mode: ViewMode) => void): () => void;
  /** Tells main which display variant is on view, for the tick in the View menu. */
  reportViewMode(mode: ViewMode): Promise<void>;
}

/** Auto-update lifecycle, pushed from main as electron-updater progresses. */
export type UpdateStatus =
  | { state: "downloading"; version: string; percent: number }
  | { state: "downloaded"; version: string }
  // The updater failed after it started (e.g. the download's signature check
  // failed): without this the pill stays on "Downloading… 100%" forever.
  | { state: "error"; message: string }
  // Nothing to show: up to date, or auto-update turned off. Clears an error.
  | { state: "idle" };
