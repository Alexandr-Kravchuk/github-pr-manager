/**
 * Browser-only dev stand-in for the preload bridge. Loaded (dynamically) by
 * main.tsx ONLY when running the Vite dev server in a plain browser, where
 * there is no Electron preload and thus no `window.api`. Lets the renderer be
 * developed and eyeballed without booting Electron.
 *
 * `?buddy=sad|curious|sleeping` picks a PR fixture set: a red PR, a review
 * asked of you, or nothing to do (default: sleeping). `?jiraAuth=token|twg` shows the
 * rejected-credentials banner for that Jira source.
 */
import { isUiStyle } from "../../shared/ui-style";
import { toUpsourcePrs } from "../../shared/upsource";
import { localClock, NO_CHECKOUT_WHY, OWN_SESSION_WHY, rankBefore, SETTLING_WHY } from "../../shared/agent-view";
import type {
  AgentAction,
  AgentItem,
  AgentState,
  WeatherKind,
  WeatherStatus,
  ClaudeSessionInfo,
  DashboardResponse,
  DataCopy,
  JiraSource,
  PrManagerApi,
  PullRequest,
  TaskPr,
  Settings,
} from "../../shared/types";
import { DEFAULT_AGENT_SETTINGS } from "../../shared/agent-defaults";
import { DEFAULT_CLAUDE_SETTINGS } from "../../shared/claude-launch";

function pr(overrides: Partial<PullRequest>): PullRequest {
  return {
    id: Math.random().toString(36).slice(2),
    hostLabel: "GitHub",
    repo: "acme/widgets",
    number: 42,
    title: "Sample pull request",
    // Its own number: a card finds the PR it waits for by URL.
    url: `https://github.com/${overrides.repo ?? "acme/widgets"}/pull/${overrides.number ?? 42}`,
    isDraft: false,
    baseRefName: "main",
    baseIsDefaultBranch: true,
    stack: null,
    blockedByStack: false,
    dependsOn: [],
    waitsForPrs: [],
    mergeHold: null,
    mergeHoldPrs: [],
    requiredReviewPending: false,
    author: { login: "octocat", avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4" },
    createdAt: new Date(Date.now() - 864e5).toISOString(),
    updatedAt: new Date(Date.now() - 36e5).toISOString(),
    lastCommitPushedAt: new Date(Date.now() - 36e5).toISOString(),
    headRefName: "feature/sample",
    headOid: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    additions: 120,
    deletions: 30,
    changedFiles: 6,
    mergeMethods: { suggested: "squash", allowed: ["merge", "squash", "rebase"] },
    requestedOfMe: (overrides.roles ?? []).includes("reviewer"),
    teamRequests: [],
    isCrossRepository: false,
    authorRepliedAt: null,
    reviewerRepliedAt: null,
    reviewRequestedAt: null,
    issueKey: null,
    issueSummary: null,
    parentKey: null,
    parentSummary: null,
    grandparentKey: null,
    grandparentSummary: null,
    reviewDecision: null,
    roles: ["author"],
    viewerHasReviewed: false,
    viewerApproved: false,
    viewerReviewedAt: null,
    viewerReviewedHead: false,
    viewerReviewedOid: null,
    myReReviewDue: false,
    hasNoReviews: true,
    isStale: false,
    unresolvedThreads: 0,
    unaddressedThreads: 0,
    totalComments: 0,
    checks: [],
    failingChecks: [],
    pendingChecks: [],
    ciState: "success",
    reviewers: [],
    awaitingReview: false,
    hasUnaddressedChangeRequest: false,
    hasUnaddressedComments: false,
    hasUnaddressedReviewFeedback: false,
    hasHumanApproval: false,
    hasConflicts: false,
    isBehindBase: false,
    canBeMerged: false,
    hasNewActivity: false,
    returnedToMe: false,
    lastSeenAt: null,
    needsAttention: false,
    isIgnored: false,
    ...overrides,
  };
}

const FIXTURES: Record<string, PullRequest[]> = {
  sad: [
    pr({
      title: "Fix flaky poller test",
      number: 101,
      baseRefName: "feature/base-work",
      baseIsDefaultBranch: false,
      failingChecks: [{ name: "CI / build", kind: "check", state: "failure", url: null }],
      checks: [{ name: "CI / build", kind: "check", state: "failure", url: null }],
      ciState: "failure",
      needsAttention: true,
    }),
    pr({ title: "Quiet green one", number: 102, hasHumanApproval: true, canBeMerged: true }),
    pr({
      title: "Approved, but its description says merge after #102",
      number: 103,
      hasHumanApproval: true,
      dependsOn: [{ repo: "acme/widgets", number: 102, url: "https://github.com/acme/widgets/pull/102" }],
      waitsForPrs: [{ repo: "acme/widgets", number: 102, url: "https://github.com/acme/widgets/pull/102" }],
    }),
  ],
  hold: [
    pr({
      title: "ENG-111606 Describe binding pages to any user role",
      number: 469,
      issueKey: "ENG-111606",
      hasHumanApproval: true,
      hasNoReviews: false,
      reviewers: [
        { login: "anna", avatarUrl: "", reviewState: "approved" },
        { login: "oleg", avatarUrl: "", reviewState: "pending" },
      ],
      mergeHold: "before the epic ENG-46111 is delivered and the clio release with clio#2235 is out",
      mergeHoldPrs: [{ repo: "acme/clio", number: 2235, url: "https://github.com/acme/clio/pull/2235" }],
      blockerPrs: [{ repo: "acme/clio", number: 2235, url: "https://github.com/acme/clio/pull/2235", id: "clio-2235", title: "ENG-111606 Bind related pages to any user role", state: "MERGED", isDraft: false, author: "octocat", headRefName: "feature/pages-by-role" }],
      failingChecks: [{ name: "Producer contract suite", kind: "check", state: "failure", url: null }],
      checks: [{ name: "Producer contract suite", kind: "check", state: "failure", url: null }],
      ciState: "failure",
      needsAttention: true,
    }),
  ],
  curious: [
    pr({
      title: "Add rate-limit backoff",
      number: 201,
      roles: ["reviewer"],
      author: { login: "teammate", avatarUrl: "" },
    }),
    pr({ title: "Waiting on review", number: 202, awaitingReview: true }),
  ],
  sleeping: [
    pr({ title: "Waiting on review", number: 301, awaitingReview: true }),
    pr({
      title: "CI still running",
      number: 302,
      pendingChecks: [{ name: "CI / e2e", kind: "check", state: "pending", url: null }],
      ciState: "pending",
    }),
  ],
  // Rich, representative set for the README hero shot: a spread of states across
  // two repos so grouping, host badges, filters and the buddy all have something
  // to show. `?buddy=showcase`.
  showcase: [
    pr({
      title: "Fix rate-limit backoff when a host returns 403",
      repo: "acme/dashboard",
      number: 142,
      totalComments: 3,
      unresolvedThreads: 1,
      failingChecks: [{ name: "CI / unit", kind: "check", state: "failure", url: null }],
      checks: [
        { name: "CI / unit", kind: "check", state: "failure", url: null },
        { name: "CI / lint", kind: "check", state: "success", url: null },
      ],
      ciState: "failure",
      awaitingReview: true,
      reviewers: [{ login: "octo-lead", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4", reviewState: "pending" }],
      needsAttention: true,
    }),
    pr({
      title: "Add a system / light / dark theme toggle to Settings",
      repo: "acme/dashboard",
      number: 139,
      reviewDecision: "CHANGES_REQUESTED",
      hasUnaddressedChangeRequest: true,
      hasUnaddressedComments: true,
      unresolvedThreads: 3,
      unaddressedThreads: 2,
      totalComments: 11,
      hasNewActivity: true,
      reviewers: [{ login: "octo-lead", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4", reviewState: "changes_requested" }],
      needsAttention: true,
    }),
    pr({
      title: "Wire up the auto-update restart prompt",
      repo: "acme/dashboard",
      number: 137,
      reviewDecision: "APPROVED",
      hasHumanApproval: true,
      canBeMerged: true,
      totalComments: 5,
      reviewers: [{ login: "octo-lead", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4", reviewState: "approved" }],
    }),
    pr({
      title: "Review: debounce the notifications probe",
      repo: "acme/poller",
      number: 88,
      roles: ["reviewer"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      awaitingReview: true,
      pendingChecks: [{ name: "CI / e2e", kind: "check", state: "pending", url: null }],
      checks: [{ name: "CI / e2e", kind: "check", state: "pending", url: null }],
      ciState: "pending",
    }),
    pr({
      title: "Persist seen-state atomically",
      repo: "acme/poller",
      number: 85,
      hasNewActivity: true,
      totalComments: 2,
      hasHumanApproval: true,
      canBeMerged: true,
      reviewers: [{ login: "octo-lead", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4", reviewState: "approved" }],
    }),
    pr({
      title: "Bump Electron to 35 and re-verify notarization",
      repo: "acme/poller",
      number: 83,
      isDraft: true,
      baseRefName: "feature/electron-35",
      baseIsDefaultBranch: false,
    }),
  ],
  // Exercises the sort/filter/group work: reviewer requests (some untouched,
  // one returned-to-me), a nobody-reviewed-yet PR, and two PRs of one ticket.
  review: [
    // The Team segment: one asked of your team now, one a teammate already
    // reviewed — GitHub dropped the team's request, the poller remembered it.
    pr({
      title: "ENG-106649: Excel import — decide what happens to rows with errors",
      repo: "acme/file-import",
      number: 15,
      issueKey: "ENG-106649",
      parentKey: "ENG-106600",
      parentSummary: "Excel import app",
      roles: ["reviewer"],
      teamRequests: ["acme/user-custom"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
    }),
    pr({
      title: "ENG-106700: Import wizard keeps the column mapping between steps",
      repo: "acme/file-import",
      number: 16,
      issueKey: "ENG-106700",
      roles: [],
      teamRequests: ["acme/user-custom"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      hasNoReviews: false,
      reviewDecision: "CHANGES_REQUESTED",
    }),
    // Muted PRs for the Ignored chip and its `only` half: one plain, one a
    // draft — an ignored draft is Ignored's alone, never Drafts'.
    pr({
      title: "Spike: try a virtualised PR list",
      repo: "acme/dashboard",
      number: 471,
      isIgnored: true,
    }),
    pr({
      title: "WIP: experiment with a second poller",
      repo: "acme/poller",
      number: 472,
      isDraft: true,
      isIgnored: true,
    }),
    pr({
      title: "Draft: split the settings screen into tabs",
      repo: "acme/dashboard",
      number: 473,
      isDraft: true,
      // Asked of you, so `To review` offers the Drafts chip for it.
      roles: ["reviewer"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4" },
    }),
    // Approved by a teammate, but branch protection still wants the code
    // owners: GitHub reports REVIEW_REQUIRED + BLOCKED, so it is not ready.
    pr({
      title: "Add a collapse() helper to the panel page object",
      repo: "acme/testkit",
      number: 463,
      issueKey: "ENG-90463",
      headRefName: "feature/eng-90463-collapse",
      reviewDecision: "REVIEW_REQUIRED",
      requiredReviewPending: true,
      hasHumanApproval: true,
      hasNoReviews: false,
      checks: [{ name: "build", kind: "check", state: "success", url: null }],
      reviewers: [{ login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4", reviewState: "approved" }],
    }),
    pr({
      title: "ENG-93373: Add response deadline for read-only MCP tools",
      repo: "acme/clio",
      number: 911,
      issueKey: "ENG-93373",
      issueSummary: "Add a response deadline for read-only MCP tools",
      parentKey: "ENG-93367",
      parentSummary: "Analyze long app creating",
      headRefName: "feature/eng-93373-deadline",
      roles: ["reviewer"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      awaitingReview: true,
      hasNoReviews: true,
      reviewers: [{ login: "me", avatarUrl: "", reviewState: "pending" }],
    }),
    pr({
      title: "ENG-93374: sync-schemas retry transient network errors per-op",
      repo: "acme/clio",
      number: 912,
      issueKey: "ENG-93374",
      issueSummary: "Retry transient network errors per operation",
      issueStatus: "Code Review",
      parentKey: "ENG-93367",
      parentSummary: "Analyze long app creating",
      headRefName: "feature/eng-93374-retry",
      roles: ["reviewer"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      awaitingReview: true,
      hasNoReviews: true,
    }),
    // Same ticket as the PR above, in a second repo — one issue key across two
    // repos is what "Group by issue" exists for, and what makes its heading
    // ("KEY · summary") visible in the browser dev mock.
    pr({
      title: "ENG-93374: cover the retry budget with e2e tests",
      repo: "acme/clio-e2e-tests",
      number: 118,
      issueKey: "ENG-93374",
      issueSummary: "Retry transient network errors per operation",
      issueStatus: "Code Review",
      parentKey: "ENG-93367",
      parentSummary: "Analyze long app creating",
      headRefName: "feature/eng-93374-docs",
      roles: ["reviewer"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      awaitingReview: true,
      hasNoReviews: true,
    }),
    // A second open change of that task: its cards stack in the block's Changes
    // column, and all the epic's cards are still equally tall.
    pr({
      title: "ENG-93374: log each retried operation",
      repo: "acme/clio-ui",
      number: 913,
      issueKey: "ENG-93374",
      issueSummary: "Retry transient network errors per operation",
      issueStatus: "Code Review",
      parentKey: "ENG-93367",
      parentSummary: "Analyze long app creating",
      headRefName: "feature/eng-93374-log",
      roles: ["reviewer"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      awaitingReview: true,
      hasNoReviews: true,
    }),
    pr({
      title: "ENG-93375: modify-entity-schema-column honors the static prefix",
      repo: "acme/clio",
      number: 929,
      issueKey: "ENG-93375",
      issueSummary: "Honor the static prefix when a column is renamed",
      // A subtask whose task has no PR here: it reaches the epic's cluster
      // through `grandparentKey`, and the card names the task it skips over.
      parentKey: "ENG-93368",
      parentSummary: "Column rename keeps the schema prefix",
      grandparentKey: "ENG-93367",
      grandparentSummary: "Analyze long app creating",
      headRefName: "feature/eng-93375",
      // I reviewed this earlier and the author pushed new changes back to me —
      // so GitHub has cleared the review request and only `reviewed-by:@me`
      // still finds it. The passive role, with returnedToMe as its one way to
      // claim attention.
      roles: ["reviewed"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      viewerHasReviewed: true,
      returnedToMe: true,
      hasNoReviews: false,
      lastSeenAt: new Date(Date.now() - 2 * 864e5).toISOString(),
      totalComments: 8,
      unresolvedThreads: 2,
      reviewers: [{ login: "me", avatarUrl: "", reviewState: "changes_requested" }],
    }),
    // Approved by me and quiet — exactly what "Hide my approvals" takes away.
    pr({
      title: "ENG-93380: Cache the tenant probe",
      repo: "acme/clio",
      number: 934,
      issueKey: "ENG-93380",
      issueSummary: "Cache the Atlassian tenant probe",
      roles: ["reviewed"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      viewerHasReviewed: true,
      viewerApproved: true,
      hasHumanApproval: true,
      hasNoReviews: false,
      reviewDecision: "APPROVED",
      canBeMerged: true,
      reviewers: [{ login: "me", avatarUrl: "", reviewState: "approved" }],
    }),
    // Approved by me on this very head, then my review was asked for again:
    // nothing waits on me — Done, with "Approve again" in its menu.
    pr({
      title: "ENG-105880: Modal window size falls back to the default when the add-on fails",
      repo: "acme/clio",
      number: 941,
      issueKey: "ENG-105880",
      roles: ["reviewer", "reviewed"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      requestedOfMe: true,
      viewerHasReviewed: true,
      viewerApproved: true,
      viewerReviewedHead: true,
      viewerReviewedAt: new Date(Date.now() - 3 * 3600e3).toISOString(),
      hasHumanApproval: true,
      hasNoReviews: false,
      reviewDecision: "APPROVED",
      canBeMerged: true,
      reviewers: [{ login: "me", avatarUrl: "", reviewState: "approved" }],
    }),
    // The author merged master in: the branch rule dismissed my approval, and
    // nothing of the PR changed — the agent offers it back.
    pr({
      title: "ENG-93390: Retry the schema sync on a transient 503",
      repo: "acme/clio",
      number: 940,
      issueKey: "ENG-93390",
      roles: ["reviewed"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      viewerHasReviewed: false,
      reviewDecision: "REVIEW_REQUIRED",
      hasNoReviews: true,
    }),
    pr({
      title: "Chore: bump deps (nobody has looked yet)",
      repo: "acme/gadgets",
      number: 44,
      issueKey: null,
      roles: ["reviewer"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      awaitingReview: true,
      hasNoReviews: true,
      createdAt: new Date(Date.now() - 9 * 864e5).toISOString(),
    }),
  ],
  // Manual QA fixture for the `trackComments` accent promise: two authored,
  // awaiting-review PRs — one with a new comment while tracking is on (amber),
  // one identical except `hasNewActivity: false` (as it would be with tracking
  // off) which must read as the grey `waiting` accent instead.
  track: [
    pr({
      title: "Track test — hasNewActivity true (tracking ON)",
      number: 501,
      awaitingReview: true,
      totalComments: 3,
      hasNewActivity: true,
    }),
    pr({
      title: "Track test — hasNewActivity false (tracking OFF)",
      number: 502,
      awaitingReview: true,
      totalComments: 3,
      hasNewActivity: false,
    }),
  ],
  // `?buddy=stale`: long-open PRs of mine (closable, with and without a Jira
  // key) next to a teammate's stale PR, which gets the badge but no close action.
  stale: [
    pr({
      title: "ENG-90001: Rework the legacy importer",
      number: 601,
      issueKey: "ENG-90001",
      issueSummary: "Rework the legacy importer",
      headRefName: "feature/eng-90001-importer",
      createdAt: new Date(Date.now() - 74 * 864e5).toISOString(),
      isStale: true,
      awaitingReview: true,
    }),
    pr({
      title: "Experiment: try a different cache layout",
      number: 602,
      createdAt: new Date(Date.now() - 41 * 864e5).toISOString(),
      isStale: true,
    }),
    pr({
      title: "ENG-90002: Old teammate PR",
      number: 603,
      issueKey: "ENG-90002",
      roles: ["reviewer"],
      author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
      createdAt: new Date(Date.now() - 50 * 864e5).toISOString(),
      isStale: true,
      awaitingReview: true,
    }),
    pr({ title: "Fresh one", number: 604, awaitingReview: true }),
  ],
};

// Upsource reviews next to the PRs of `?buddy=review`, mapped by the real
// `toUpsourcePrs`: one asked of you (sharing ENG-90463 with a PR above), one of
// yours with a concern, one of yours every reviewer accepted.
const UPSOURCE_USERS = new Map(
  [
    { userId: "me", name: "You", login: "me" },
    { userId: "ak", name: "Avery Kim", login: "a.kim" },
    { userId: "md", name: "Morgan Diaz", login: "m.diaz" },
    { userId: "kb", name: "Kai Brooks", login: "k.brooks" },
  ].map((u) => [u.userId, u]),
);
const upsourceAt = (hoursAgo: number) => Date.now() - hoursAgo * 3_600_000;
const UPSOURCE_REVIEWS = toUpsourcePrs(
  [
    {
      reviewId: { projectId: "acme", reviewId: "CR-1795" },
      title: "ENG-90463 Panel page object: wait for the collapse animation",
      participants: [
        { userId: "ak", role: 1, state: 2 },
        { userId: "md", role: 2, state: 3 },
        { userId: "me", role: 2, state: 1 },
        { userId: "kb", role: 2, state: 2 },
      ],
      state: 1,
      isUnread: true,
      createdAt: upsourceAt(30),
      updatedAt: upsourceAt(2),
      completionRate: { completedCount: 1, reviewersCount: 3, hasConcern: false },
      discussionCounter: { count: 0, unresolvedCount: 0 },
      deadline: upsourceAt(-48),
    },
    {
      reviewId: { projectId: "acme", reviewId: "CR-1759" },
      title: "ENG-90512 Distance unit lookup and its default setting",
      participants: [
        { userId: "me", role: 1, state: 2 },
        { userId: "ak", role: 2, state: 3 },
        { userId: "md", role: 2, state: 3 },
        { userId: "kb", role: 2, state: 4 },
      ],
      state: 1,
      createdAt: upsourceAt(70),
      updatedAt: upsourceAt(20),
      completionRate: { completedCount: 2, reviewersCount: 3, hasConcern: true },
      discussionCounter: { count: 3, unresolvedCount: 2 },
      deadline: upsourceAt(30),
    },
    {
      reviewId: { projectId: "acme", reviewId: "CR-1792" },
      title: "ENG-90530 Expression editor keeps focus on apply",
      participants: [
        { userId: "me", role: 1, state: 2 },
        { userId: "ak", role: 2, state: 3 },
        { userId: "md", role: 2, state: 3 },
        { userId: "kb", role: 2, state: 3 },
      ],
      state: 1,
      isReadyToClose: true,
      createdAt: upsourceAt(50),
      updatedAt: upsourceAt(40),
      completionRate: { completedCount: 3, reviewersCount: 3, hasConcern: false },
      discussionCounter: { count: 1, unresolvedCount: 0 },
    },
  ],
  UPSOURCE_USERS,
  "me",
  "https://upsource.example.com",
).map((p) => ({
  ...p,
  // `applyActivity` sets this in the app; the mock skips it.
  needsAttention: p.roles.includes("reviewer") || p.hasUnaddressedChangeRequest || p.unresolvedThreads > 0,
}));
FIXTURES.review.push(...UPSOURCE_REVIEWS);

// The PR agent's Board, chip and statuses: PRs in every state it shows. `?buddy=agent`.
FIXTURES.agent = [
  ...FIXTURES.showcase,
  ...FIXTURES.review,
  // Two of yours the agent can't start on: one from a fork (it never pushes
  // there), one a Claude session of yours already works on.
  pr({
    id: "mock-fork-pr",
    repo: "acme/widgets",
    number: 47,
    url: "https://github.com/acme/widgets/pull/47",
    title: "feat: agent defaults that keep up",
    headRefName: "agent-defaults",
    isCrossRepository: true,
    hasConflicts: true,
    hasNoReviews: false,
    reviewDecision: "CHANGES_REQUESTED",
  }),
  pr({
    id: "mock-session-pr",
    repo: "acme/clio",
    number: 64,
    url: "https://github.com/acme/clio/pull/64",
    title: "fix: why settings reset on Windows",
    headRefName: "fix/settings-reset",
    ciState: "failure",
    failingChecks: [{ name: "build", kind: "check", state: "failure", url: "https://github.com/acme/clio/actions/runs/1" }],
  }),
  // Asked again after my change request; the agent's re-review of this head
  // found nothing blocking and had nothing to post — Approve is one click.
  pr({
    id: "mock-approvable-pr",
    repo: "acme/chat-shared",
    number: 298,
    url: "https://github.com/acme/chat-shared/pull/298",
    title: "APD-15172 The chat's colour table, and chat-ui colours from variables",
    roles: ["reviewer", "reviewed"],
    author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
    viewerHasReviewed: true,
    viewerReviewedAt: new Date(Date.now() - 26 * 3600e3).toISOString(),
    hasNoReviews: false,
    reviewDecision: "CHANGES_REQUESTED",
    reviewers: [{ login: "me", avatarUrl: "", reviewState: "changes_requested" }],
    // `?verdict=1`: the comment the agent posted is in the snapshot already.
    ...(new URLSearchParams(window.location.search).has("verdict") ? { updatedAt: new Date(Date.now() - 60_000).toISOString() } : {}),
  }),
  // A review asked of you in a repository you never cloned, with the agent's own
  // cloning off: its card offers "Clone and review".
  pr({
    id: "mock-no-checkout-pr",
    repo: "acme/file-import-app",
    number: 2,
    url: "https://github.com/acme/file-import-app/pull/2",
    title: "ENG-106645 Start an Excel import from Settings",
    issueKey: "ENG-106645",
    parentKey: "ENG-106600",
    parentSummary: "Excel import app",
    roles: ["reviewer"],
    requestedOfMe: true,
    author: { login: "teammate", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4" },
  }),
  // Yours, approved — but the approval's text lists points: the dashboard holds
  // Merge until you mark it read (👀), and the card says so in Your turn.
  pr({
    id: "mock-feedback-pr",
    repo: "acme/dashboard",
    number: 68,
    url: "https://github.com/acme/dashboard/pull/68",
    title: "fix: Board offers Approve on the head's latest review, whatever day it ended",
    reviewDecision: "APPROVED",
    hasHumanApproval: true,
    hasNoReviews: false,
    awaitingReview: false,
    hasUnaddressedReviewFeedback: true,
    reviewers: [{ login: "octo-lead", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4", reviewState: "approved" }],
    reviewFeedback: [
      {
        reviewId: "PRR_mock68",
        login: "octo-lead",
        url: "https://github.com/acme/dashboard/pull/68#pullrequestreview-1",
        submittedAt: new Date(Date.now() - 40 * 60e3).toISOString(),
        updatedAt: new Date(Date.now() - 40 * 60e3).toISOString(),
        ackBeforeEdit: false,
        excerpt: "Review mode: full (six lenses). Decision: approve (minor issues). The logic is focused and has shared-level tests. One low-confidence Major and two Minors below.",
        points: [
          { severity: "major", text: "low confidence — `src/shared/agent-view.ts:566` - approvableRun picks the latest run by finishedAt, which later actions stamp again." },
          { severity: "minor", text: "`src/shared/agent-view.ts:566` - a closed run with no plan may still count as approvable." },
          { severity: "minor", text: "`src/main/agent/index.ts:1078` - the refusal of a superseded run has no main-process test." },
        ],
      },
    ],
  }),
  // Yours, the change request answered, nobody asked again: "Ask for review again".
  pr({
    id: "mock-answered-pr",
    repo: "acme/dashboard",
    number: 134,
    url: "https://github.com/acme/dashboard/pull/134",
    title: "Agent: a session you take over follows your rules",
    reviewDecision: "CHANGES_REQUESTED",
    hasNoReviews: false,
    awaitingReview: false,
    hasUnaddressedChangeRequest: true,
    answeredChangeRequests: ["octo-lead"],
    unresolvedThreads: 2,
    reviewers: [{ login: "octo-lead", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4", reviewState: "changes_requested" }],
  }),
  // Yours, approved, nobody left to answer — CI still running: "With reviewers" names CI, not the reviewer.
  pr({
    id: "mock-approved-ci-pr",
    repo: "acme/dashboard",
    number: 69,
    url: "https://github.com/acme/dashboard/pull/69",
    title: "chore: show what holds an approved PR",
    reviewDecision: "APPROVED",
    hasHumanApproval: true,
    hasNoReviews: false,
    awaitingReview: false,
    ciState: "pending",
    pendingChecks: [{ name: "CI / unit", kind: "check", state: "pending", url: null }],
    checks: [{ name: "CI / unit", kind: "check", state: "pending", url: null }],
    reviewers: [{ login: "octo-lead", avatarUrl: "https://avatars.githubusercontent.com/u/9919?v=4", reviewState: "approved" }],
  }),
];

const mood = new URLSearchParams(window.location.search).get("buddy") ?? "sleeping";
// `?jiraAuth=token` / `?jiraAuth=twg` shows the rejected-credentials banner and
// the matching Settings state, which a working mock never reaches.
// `?weather=rain` (any WeatherKind) previews the header's weather icon;
// none shows no weather.
const weatherParam = new URLSearchParams(window.location.search).get("weather");
let WEATHER: WeatherStatus = weatherParam
  ? { state: "ok", kind: weatherParam as WeatherKind, place: "Kyiv, Ukraine", temperatureC: 4, fetchedAt: Date.now() }
  : { state: "off" };

// `?dataCopy=inside|outside` previews the banner about a packaged app's copy of the data folder.
const dataCopyParam = new URLSearchParams(window.location.search).get("dataCopy");
const DATA_COPY: DataCopy | null =
  dataCopyParam === "inside" || dataCopyParam === "outside"
    ? {
        appName: "Claude",
        dir: "C:\\Users\\you\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\PR Dashboard",
        where: dataCopyParam,
        changedAt: Date.now() - 3 * 86_400_000,
      }
    : null;

const jiraAuthParam = new URLSearchParams(window.location.search).get("jiraAuth");
const jiraAuth: JiraSource | null = jiraAuthParam === "token" || jiraAuthParam === "twg" ? jiraAuthParam : null;

const snapshot: DashboardResponse = {
  ...(jiraAuth ? { jiraHealth: { state: "auth" as const, queried: 3, resolved: 0, source: jiraAuth } } : {}),
  pullRequests: FIXTURES[mood] ?? FIXTURES.sleeping,
  errors: [],
  // Two hosts so the header's host pills act as filters; GHE's budget is low on
  // purpose, so its dot shows the amber state.
  rateLimits: [
    { hostLabel: "GitHub", remaining: 4980, limit: 5000, cost: 20, resetAt: new Date().toISOString(), fetchedAt: new Date().toISOString() },
    { hostLabel: "GHE", remaining: 320, limit: 5000, cost: 20, resetAt: new Date().toISOString(), fetchedAt: new Date().toISOString() },
    // Upsource reports no budget: an empty `resetAt` reads as "no budget", a green dot.
    { hostLabel: "Upsource", remaining: 0, cost: 0, resetAt: "", fetchedAt: new Date().toISOString() },
  ],
  fetchedAt: new Date().toISOString(),
  version: "dev",
  // The tasks' PRs with no card, for the task blocks of "Group by parent task".
  taskPrs: [
    ["ENG-93373", "acme/clio", 905, "Read the MCP deadline from settings", true, false],
    ["ENG-93373", "acme/clio-e2e-tests", 121, "Check the MCP deadline", false, true],
    ["ENG-93374", "acme/clio", 899, "Extract the retry policy", true, false],
    ["ENG-93375", "acme/clio-e2e-tests", 117, "test(schema): rename a prefixed column", true, false],
  ].map(([issueKey, repo, number, title, merged, viewerApproved]) => ({
    id: `task-${number}`, issueKey, repo, number, title: `${issueKey} ${title}`, merged, viewerApproved,
    url: `https://github.com/${repo}/pull/${number}`,
  })) as TaskPr[],
};

// `?ui=<style>` (neumorphism, softui, claymorphism, neobrutalism, bento, glassmorphism, terminal, paper, creatio) previews a look (Settings › Appearance).
const uiParam = new URLSearchParams(window.location.search).get("ui");
const styleOfferParam = new URLSearchParams(window.location.search).get("styleOffer") === "1";
const mockUiStyle = isUiStyle(uiParam) ? uiParam : "flat";

const settings: Settings = {
  pollIntervalSeconds: 60,
  launchAtLogin: false,
  autoUpdate: false,
  closeToTray: true,
  theme: "system",
  uiStyle: mockUiStyle,
  trackComments: true,
  highlightDrafts: true,
  notifications: {
    enabled: true,
    native: true,
    sound: false,
    events: { yourTurn: true, ciFailed: true, goodNews: true },
  },
  hosts: [{ label: "GitHub", graphqlUrl: "https://api.github.com/graphql", repos: ["acme/widgets"] }],
  upsource: { baseUrl: "https://upsource.example.com" },
  claude: { ...DEFAULT_CLAUDE_SETTINGS, enabled: true },
  agent: structuredClone(DEFAULT_AGENT_SETTINGS),
  staleAfterDays: 30,
};

/** Running Claude sessions, matched to the `?buddy=review` fixtures by their head branch. */
const MOCK_PUBLISH_RULE = {
  rule: "Bash(/c/Users/you/.prd-dashboard/review-publish/bin/pr-review-publish.sh *)",
  file: "C:\\Users\\you\\.claude\\settings.json",
};
let mockPublishRulePresent = false;

const CLAUDE_SESSIONS: ClaudeSessionInfo[] = [
  {
    id: "00000000-0000-4000-8000-000000000001",
    name: "🚀 ENG-93373 · Deadline for the reminder job",
    status: "busy",
    where: "desktop",
    prKeys: [],
    repoKeys: ["github.com/acme/clio"],
    branch: "feature/eng-93373-deadline",
  },
  {
    // A second session on the same PR: its button's main part opens the menu.
    id: "00000000-0000-4000-8000-000000000007",
    name: "🐟 ENG-93373 · Deadline docs",
    status: "idle",
    where: "desktop",
    prKeys: [],
    repoKeys: ["github.com/acme/clio"],
    branch: "feature/eng-93373-deadline",
  },
  {
    id: "00000000-0000-4000-8000-000000000002",
    name: "✋🏻 ENG-93374 · Retry the webhook delivery",
    status: "waiting",
    waitingFor: "input needed",
    where: "terminal",
    prKeys: [],
    repoKeys: ["github.com/acme/clio"],
    branch: "feature/eng-93374-retry",
  },
  {
    // A routine whose subagent drives this PR: the button says "Routine".
    id: "00000000-0000-4000-8000-000000000003",
    name: "🔴 Drive red prs green",
    status: "busy",
    routine: true,
    where: "desktop",
    prKeys: [],
    repoKeys: ["github.com/acme/clio"],
    branch: "feature/eng-93375",
  },
  {
    id: "00000000-0000-4000-8000-000000000005",
    name: "🔀 ENG-93374 · Retry budget docs",
    status: "paused",
    where: "desktop",
    prKeys: [],
    repoKeys: ["github.com/acme/clio-knowledge"],
    branch: "feature/eng-93374-docs",
    lastActivityAt: Date.now() - 3 * 36e5,
  },
  {
    // An "Explain all" overview: it holds the ENG-93367 heading, none of the cards.
    id: "00000000-0000-4000-8000-000000000006",
    name: "✋🏻 ENG-93367 · Overview of the open reviews",
    status: "waiting",
    waitingFor: "input needed",
    where: "desktop",
    prKeys: [],
    groups: [{ kind: "explain", key: "ENG-93367" }],
    repoKeys: ["github.com/acme/clio"],
    branch: "main",
  },
  {
    // On the `?buddy=agent` PR #64: its Board card switches here.
    id: "00000000-0000-4000-8000-000000000007",
    name: "Settings reset on Windows",
    status: "idle",
    where: "desktop",
    prKeys: [],
    repoKeys: ["github.com/acme/clio"],
    branch: "fix/settings-reset",
  },
  {
    id: "00000000-0000-4000-8000-000000000004",
    name: "widgets-7f",
    status: "busy",
    where: "background",
    prKeys: [],
    repoKeys: ["github.com/acme/clio"],
    branch: "feature/eng-93375",
  },
];

/**
 * The agent's state for `?buddy=agent`: two runs with a plan, one queued, a
 * brief, a failure and a shadow review waiting, a finished one. Actions change
 * it in memory, so the Board and the companion can be tried in a browser.
 * Every other fixture set has the agent off, as a fresh install does.
 */
function mockAgentState(): AgentState {
  const prs = snapshot.pullRequests;
  const byNumber = (n: number) => prs.find((p) => p.number === n);
  const now = Date.now();
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const runId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const item = (n: number, over: Partial<AgentItem>): AgentItem | null => {
    const pr = byNumber(n);
    if (!pr) return null;
    return {
      runId: runId(n),
      key: `${pr.id}|review|${pr.headOid}`,
      prId: pr.id,
      prNumber: pr.number,
      repo: pr.repo,
      url: pr.url,
      title: pr.title,
      hostLabel: pr.hostLabel,
      scenario: "review",
      mode: "shadow",
      state: "queued",
      headline: "Queued: review",
      queuedAt: iso(20 * 60_000),
      ...over,
    };
  };
  const items = [
    item(911, { state: "working", headline: "Reviewing", startedAt: iso(3 * 60_000), sessionId: "11111111-1111-4111-8111-111111111111" }),
    item(44, { state: "working", headline: "Reviewing", startedAt: iso(40_000), sessionId: "22222222-2222-4222-8222-222222222222" }),
    item(88, { state: "queued", headline: "Queued: review" }),
    // You stopped a run: a note on its card, not a decision.
    item(139, {
      scenario: "drive",
      reasons: ["comments"],
      state: "done",
      headline: "Stopped by you",
      finishedAt: iso(50 * 60_000),
      sessionId: "66666666-6666-4666-8666-666666666666",
      worktree: "/tmp/agent-clio-139",
    }),
    item(912, {
      scenario: "brief",
      mode: "on",
      state: "needsYou",
      result: {
        summary: "Retries every sync operation with a bounded budget; the retry itself has no overall time limit.",
        asks: [],
        authorQuestions: ["Is an unbounded total retry time acceptable for sync-schemas?", "The public contract of sync-schemas changed — is it agreed with its consumers?"],
        findings: [{ severity: "major", text: "No overall time limit on the retry loop", where: "src/sync/retry.ts:41" }],
        structured: true,
      },
      headline: "Brief ready",
      finishedAt: iso(15 * 60_000),
      sessionId: "33333333-3333-4333-8333-333333333333",
      worktree: "/tmp/agent-clio-912",
      output:
        "Problem: transient network errors fail the whole sync.\nApproach: retry each operation with a bounded budget.\nRisky parts: the retry has no overall time limit.\n\nDecisions for you:\n1. Is an unbounded retry acceptable?\n2. The public contract of sync-schemas changed: agreed?",
      diagrams: {
        checked: true,
        list: [
          {
            title: "Flow",
            source:
              'sequenceDiagram\n  participant S as SyncSchemas\n  participant R as RetryPolicy (new)\n  participant A as CreatioApi\n  S->>R: run(operation)\n  R->>A: send request\n  A-->>R: transient error\n  R->>R: wait with backoff\n  R->>A: send again\n  A-->>R: ok\n  R-->>S: result',
          },
        ],
      },
    }),
    item(118, { state: "error", headline: "No checkout of acme/clio-knowledge: set its folder in Settings > Claude", finishedAt: iso(30 * 60_000) }),
    item(929, {
      state: "needsYou",
      headline: "Would post: request changes, 1 inline comment, 1 reply, 1 diagram — 1 held back for you",
      diagrams: {
        checked: true,
        list: [
          {
            title: "Architecture",
            source:
              'flowchart LR\n  designer["Schema designer"] --> rename["Rename()"]\n  rename --> column["SchemaColumn"]\n  guard["Prefix guard"] --> column\n  column --> db[("Database")]\n  classDef existing fill:#FDEBD9,stroke:#E8832A,color:#7A3E0C\n  classDef newComp fill:#DDF2E2,stroke:#28A745,color:#145A26\n  classDef extended fill:#E1E8F4,stroke:#4A6FA5,color:#22385C\n  class designer,db existing\n  class guard newComp\n  class rename,column extended',
          },
        ],
      },
      result: {
        summary: "Renaming an entity still drops the Usr prefix from its schema column (AC-2); the rest of the change is sound.",
        asks: [],
        findings: [
          { severity: "major", text: "Rename() rebuilds the name from Caption, losing the Usr prefix", where: "src/Schema/SchemaColumn.cs:142" },
          { severity: "minor", text: "The guard checks the caption, not the name", where: "src/Schema/SchemaColumn.cs:88" },
          { severity: "note", text: "AC-1 and AC-3 are covered by the new tests", where: "" },
          { severity: "note", text: "No Jira task found for the follow-up refactoring", where: "" },
        ],
        authorQuestions: [],
        structured: true,
      },
      finishedAt: iso(5 * 60_000),
      sessionId: "44444444-4444-4444-8444-444444444444",
      worktree: "/tmp/agent-clio-929",
      runFolder: "/tmp/prd-agent/929",
      output: "Prepared a review: request changes, one inline comment, one reply.",
      // A big PR: the review followed its brief on its own, and keeps the brief readable.
      brief:
        "Problem: renaming an entity loses its Usr prefix.\nApproach: keep the static prefix in the designer and guard the rename.\nRisky parts: the schema column rebuilds its name from the caption.\n\nDecisions for you:\n1. Should existing renamed columns be migrated?",
      plan: {
        event: "REQUEST_CHANGES",
        body: "**Summary.** The rename keeps the static prefix in the designer now, but the schema column still drops it when the entity is renamed (AC-2).\n\n**Requirement coverage.** AC-1 covered, AC-2 missing, AC-3 covered.",
        comments: [{ path: "src/Schema/SchemaColumn.cs", line: 142, body: "**Major — AC-2.** `Rename()` rebuilds the name from `Caption`, so the `Usr` prefix is lost: renaming `UsrAccount` gives `Account`. Keep the prefix from the old name." }],
        replies: [{ replyTo: 1001, body: "Still applies at the head: the guard on line 88 checks the caption, not the name." }],
        resolves: 0,
        escalations: [],
        diagrams: 1,
        // A follow-up the session wrote in a colleague's thread: set aside, not sent.
        held: [
          {
            kind: "reply",
            replyTo: 1003,
            author: "a-colleague",
            url: "https://github.com/acme/clio/pull/929#discussion_r1003",
            body: "Follow-up: the Jira task still lists this as open. Who signed it off?",
          },
        ],
      },
    }),
    item(934, {
      key: `${byNumber(934)?.id}|rereview|${byNumber(934)?.headOid}|reply@${iso(30 * 60_000)}`,
      scenario: "rereview",
      state: "needsYou",
      result: {
        summary: "The author fixed 2 of your 3 threads; on the third they argue the null check belongs to the caller.",
        asks: [],
        findings: [{ severity: "major", text: "load() still dereferences a null config", where: "src/config/loader.ts:57" }],
        authorQuestions: [],
        structured: true,
      },
      headline: "Would post: comment, 1 resolve, 1 dispute for you",
      finishedAt: iso(8 * 60_000),
      sessionId: "66666666-6666-4666-8666-666666666666",
      worktree: "/tmp/agent-clio-934",
      runFolder: "/tmp/prd-agent/934",
      output: "Re-review: one thread fixed at the head, one where the author disagrees — handed back to you.",
      plan: {
        event: "COMMENT",
        body: "**Re-review.** The tenant probe now caches per host (thread on TenantProbe.cs:40 — fixed, resolving).",
        comments: [],
        replies: [],
        resolves: 1,
        escalations: [{ replyTo: 2002, body: "The author says the probe cache is per tenant by design; the finding says a stale entry outlives a tenant switch. A design call — yours." }],
      },
    }),
    item(142, {
      key: `${byNumber(142)?.id}|drive|${byNumber(142)?.headOid}|ci`,
      scenario: "drive",
      state: "needsYou",
      headline: "Would push 2 commits: fix: back off on 403 with retry-after",
      reasons: ["ci"],
      finishedAt: iso(3 * 60_000),
      sessionId: "77777777-7777-4777-8777-777777777777",
      worktree: "/tmp/agent-dashboard-142",
      drive: {
        base: byNumber(142)?.headOid ?? "0".repeat(40),
        head: "e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3",
        reasons: ["ci"],
        commits: [
          { oid: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", subject: "test: cover a 403 with retry-after" },
          { oid: "e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3", subject: "fix: back off on 403 with retry-after" },
        ],
        stat: " src/main/poller.ts        | 12 ++++++------\n tests/poller.test.cjs     | 18 ++++++++++++++++++\n 2 files changed, 24 insertions(+), 6 deletions(-)",
        patch: "diff --git a/src/main/poller.ts b/src/main/poller.ts\n@@ -561,7 +561,13 @@\n-    const wait = 60_000;\n+    const retryAfter = Number(res.headers.get(\"retry-after\"));\n+    const wait = Number.isFinite(retryAfter) ? retryAfter * 1000 : 60_000;\n",
      },
    }),
    item(85, {
      key: `${byNumber(85)?.id}|merge|${byNumber(85)?.headOid}`,
      scenario: "merge",
      mode: "on",
      state: "needsYou",
      headline: "Ready to merge — squash",
      finishedAt: iso(2 * 60_000),
      mergeMethods: byNumber(85)?.mergeMethods,
      mergeMethod: "squash",
    }),
    // Your PR's self-review found a product decision only you can make.
    item(137, {
      key: `${byNumber(137)?.id}|drive|${byNumber(137)?.headOid}|self`,
      scenario: "drive",
      reasons: ["self"],
      state: "needsYou",
      headline: "Would push 1 commit: fix: keep the Usr prefix on rename",
      finishedAt: iso(6 * 60_000),
      sessionId: "88888888-8888-4888-8888-888888888888",
      worktree: "/tmp/agent-dashboard-137",
      result: {
        summary: "Fixed the prefix on rename; one finding is a product decision.",
        asks: [{ question: "Should the retry threshold be configurable per environment?", options: ["Yes, a system setting", "No, keep it fixed"] }],
        findings: [],
        authorQuestions: [],
        structured: true,
      },
      drive: {
        base: byNumber(137)?.headOid ?? "0".repeat(40),
        head: "f".repeat(40),
        reasons: ["self"],
        commits: [{ oid: "f".repeat(40), subject: "fix: keep the Usr prefix on rename" }],
        stat: " src/Schema/SchemaColumn.cs | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)",
        patch: "",
      },
    }),
    // A review the agent sent a moment ago: the author's move now, the snapshot not caught up yet.
    item(603, { state: "done", headline: "Published: request changes, 2 inline comments", published: true, finishedAt: iso(40 * 60_000) }),
    item(940, {
      key: `${byNumber(940)?.id}|reapprove|${byNumber(940)?.headOid}`,
      scenario: "reapprove",
      state: "needsYou",
      headline: "Only the base changed — approve again",
      reapproval: { logins: ["me"], oldHead: "4f1c2e9a7b3d5e6f" },
      finishedAt: iso(2 * 60_000),
    }),
    item(298, {
      key: `mock-approvable-pr|rereview|${byNumber(298)?.headOid}`,
      scenario: "rereview",
      state: "done",
      headline: "Reviewed — nothing to post",
      finishedAt: iso(23 * 60_000),
      // `?verdict=1`: the review went out as a comment, its approve held — the Board's held-verdict card.
      ...(new URLSearchParams(window.location.search).has("verdict")
        ? { published: true, verdictHeld: "APPROVE" as const, headline: "Published: comment (approve held: automatic publication is off in Settings)" }
        : {}),
      result: {
        summary: "Moves the chat's colours into a shared table with a chat-ui mapping layer; all review threads are closed and only my formal changes-requested still stands.",
        asks: [],
        authorQuestions: [],
        findings: [
          { severity: "minor", text: "The withdrawn Major on the dark selector rests partly on claims about hosts outside this repository.", where: "packages/chat-shared/src/theme/theme.css:122" },
          { severity: "note", text: "My standing \"changes requested\" is formal only — no finding of mine remains open.", where: "" },
        ],
        structured: true,
      },
    }),
  ].filter((i): i is AgentItem => i !== null);
  // A PR the agent merged this morning: gone from the dashboard, done today.
  items.push({
    runId: runId(931),
    key: "PR_merged_931|merge|1a2b3c",
    prId: "PR_merged_931",
    prNumber: 931,
    repo: "acme/dashboard",
    url: "https://github.com/acme/dashboard/pull/931",
    title: "Back off on secondary rate limits",
    hostLabel: prs[0]?.hostLabel ?? "GitHub",
    scenario: "merge",
    mode: "on",
    state: "done",
    headline: "Merged (squash), branch deleted",
    queuedAt: iso(3 * 3_600_000),
    finishedAt: iso(2 * 3_600_000),
  });
  // A PR you merged a moment ago: gone from the dashboard, its Jira dry run still waits on the Board.
  items.push({
    runId: runId(930),
    key: "PR_merged_930|afterMerge|0f1e2d",
    prId: "PR_merged_930",
    prNumber: 930,
    repo: "acme/clio",
    url: "https://github.com/acme/clio/pull/930",
    title: "Document the retry budget",
    hostLabel: prs[0]?.hostLabel ?? "GitHub",
    scenario: "afterMerge",
    mode: "on",
    state: "needsYou",
    headline: "Jira dry run ready — apply it in a session",
    queuedAt: iso(12 * 60_000),
    finishedAt: iso(9 * 60_000),
    sessionId: "55555555-5555-4555-8555-555555555555",
    output: "Would resolve ENG-93380 (Done → Closed): merged PR #930 implements every acceptance criterion.\nWould leave ENG-93374 open: its PR #912 is still in review.\n\nApply these changes?",
  });
  const run = (n: number, steps: Array<[string, "pending" | "in_progress" | "completed"]>, activity: string) => ({
    runId: runId(n),
    progress: {
      sessionId: null,
      steps: steps.map(([subject, status], i) => ({ id: String(i + 1), subject, status })),
      pendingCreates: [],
      activity,
      lastText: null,
      toolCalls: 12,
      rateLimit: { status: "allowed", resetsAt: null },
      backgroundTasks: 0,
      result: null,
    },
    recent: [
      { at: iso(150_000), text: `$ gh pr view ${n} --json title,body,files` },
      { at: iso(120_000), text: `$ gh pr diff ${n}` },
      { at: iso(60_000), text: activity },
    ],
    paused: false,
  });
  return {
    enabled: true,
    items,
    running: [
      run(
        911,
        [
          ["Check whether you already reviewed it", "completed"],
          ["Read the Jira task", "completed"],
          ["Collect the diff", "completed"],
          ["Run 5 reviewers in parallel", "in_progress"],
          ["Decide", "pending"],
          ["Write up the review", "pending"],
        ],
        "Agent: security reviewer",
      ),
      run(44, [["Read the PR", "in_progress"], ["Review the dependency bumps", "pending"]], "$ gh pr diff 44"),
    ].filter((r) => items.some((i) => i.runId === r.runId)),
    idle: Object.fromEntries(
      prs.map((p) => [
        p.id,
        p.id === "mock-fork-pr"
          ? "Yours, from a fork — the agent pushes only to branches of the repository itself"
          : p.id === "mock-session-pr"
            ? OWN_SESSION_WHY
            : p.id === "mock-approvable-pr"
              ? "Its last run on this head ended: Reviewed — nothing to post"
              : p.id === "mock-no-checkout-pr" && !settleMock(prs).settling
              ? `${NO_CHECKOUT_WHY}${p.repo} — clone it with \`git clone https://github.com/${p.repo}.git ~/Projects/file-import-app\`, set its folder in Settings › Claude, or let the agent clone it (Settings › Agent)`
              : settleMock(prs).settling?.[p.id]
              ? `${SETTLING_WHY} — no push, reply or review request for 15 min; the agent starts at ${localClock(settleMock(prs).settling![p.id])}`
              : p.roles.includes("author")
              ? "Yours: nothing for the agent yet"
              : p.isDraft
                ? "Draft: picked up once ready for review"
                : "Nothing for the agent",
      ]),
    ),
    // `?settle=1`: reviews asked of you that nothing started wait for their PR to settle — the Board's countdown.
    ...settleMock(prs),
    runsToday: 6,
    perDay: 30,
    parallel: 2,
    // `?held=1`: Claude's session limit holds the queue for the next hour (the Board's Try now).
    ...(new URLSearchParams(window.location.search).has("held")
      ? { heldUntil: new Date(Date.now() + 3_600_000).toISOString(), heldWhy: "Claude's session limit reached" }
      : { heldUntil: null }),
    costToday: 14.37,
    costPerDay: 50,
    headerChip: true,
    trayState: true,
    paused: false,
    quietUntil: null,
    acceptedUnchanged: 4,
    suggestOn: false,
    // Your PR an SDLC orchestrator run drives: its card wears the run's badge.
    orchestrated: Object.fromEntries(
      [byNumber(139)].filter((p): p is PullRequest => Boolean(p)).map((p) => [p.id, { key: "ENG-93412", stage: "fixing review" }]),
    ),
    // The agent's own cloning is off, and nothing of acme/file-import-app is checked out.
    // With `?settle=1` it is checked out, so its card shows the countdown instead.
    noCheckout: new URLSearchParams(window.location.search).has("settle") ? [] : prs.filter((p) => p.repo === "acme/file-import-app").map((p) => p.id),
  };
}

function settleMock(prs: readonly PullRequest[]): Pick<AgentState, "settling"> {
  if (!new URLSearchParams(window.location.search).has("settle")) return {};
  const at = new Date(Date.now() + 12 * 60_000 + 30_000).toISOString();
  return { settling: Object.fromEntries(prs.filter((p) => p.requestedOfMe && !p.isDraft).map((p) => [p.id, at])) };
}

const agentListeners = new Set<(s: AgentState) => void>();
/** PRs marked read whose feedback the next poll shows gone, as GitHub's would. */
const readOnNextPoll = new Set<string>();
let agentState: AgentState =
  mood === "agent"
    ? mockAgentState()
    : { enabled: false, items: [], running: [], idle: {}, runsToday: 0, perDay: 30, parallel: 2, heldUntil: null, headerChip: true, trayState: true, paused: false, quietUntil: null, acceptedUnchanged: 0, suggestOn: false };

async function mockAgentAction(action: AgentAction): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!agentState.enabled) return { ok: false, error: "The agent is off: switch it on in Settings > Agent." };
  const items = agentState.items.map((i) => ({ ...i }));
  const at = new Date().toISOString();
  if (action.type === "pauseAgent" || action.type === "resumeAgent") {
    const paused = action.type === "pauseAgent";
    agentState = { ...agentState, paused, running: agentState.running.map((r) => ({ ...r, paused })), ...(paused ? {} : { heldUntil: null, heldWhy: null }) };
    for (const l of agentListeners) l(agentState);
    return { ok: true };
  }
  // Try now: the usage-limit wait ends (main lets one run go first).
  if (action.type === "tryNow") {
    agentState = { ...agentState, heldUntil: null, heldWhy: null };
    for (const l of agentListeners) l(agentState);
    return { ok: true };
  }
  // Your approval again answers the request: GitHub stops listing you as asked.
  if (action.type === "approveAgain") {
    const pr = snapshot.pullRequests.find((p) => p.id === action.prId);
    if (!pr) return { ok: false, error: "That PR is not on the dashboard any more." };
    pr.requestedOfMe = false;
    pr.roles = pr.roles.filter((r) => r !== "reviewer");
    return { ok: true };
  }
  // The reviewers asked again: the ball is back with them.
  if (action.type === "askReview") {
    const pr = snapshot.pullRequests.find((p) => p.id === action.prId);
    if (!pr) return { ok: false, error: "That PR is not on the dashboard any more." };
    const asked = pr.answeredChangeRequests ?? [];
    pr.reviewers = pr.reviewers.map((r) => (asked.includes(r.login) ? { ...r, reviewState: "pending" as const } : r));
    Object.assign(pr, { hasUnaddressedChangeRequest: false, answeredChangeRequests: undefined, awaitingReview: true });
    return { ok: true };
  }
  // Your approval on the agent's review: GitHub shows it on the head, and stops listing you as asked.
  if (action.type === "approve") {
    const item = items.find((i) => i.runId === action.runId);
    const pr = item ? snapshot.pullRequests.find((p) => p.id === item.prId) : undefined;
    if (!item || !pr) return { ok: false, error: "That run is gone." };
    Object.assign(item, { published: true, finishedAt: at, headline: `Approved by you on ${(pr.headOid ?? "").slice(0, 7)}` });
    agentState = { ...agentState, items };
    for (const l of agentListeners) l(agentState);
    Object.assign(pr, { requestedOfMe: false, myReReviewDue: false, viewerApproved: true, viewerHasReviewed: true, viewerReviewedHead: true, viewerReviewedAt: at, roles: pr.roles.filter((r) => r !== "reviewer") });
    return { ok: true };
  }
  // 👀 on the approvals: the feedback reads as read, and GitHub's own state (approved) decides the card.
  if (action.type === "markFeedbackRead") {
    const pr = snapshot.pullRequests.find((p) => p.id === action.prId);
    if (!pr) return { ok: false, error: "That PR is not on the dashboard any more." };
    // As in the app: the 👀 goes out (a moment), and only the next poll shows the feedback gone.
    await new Promise((r) => setTimeout(r, 1500));
    readOnNextPoll.add(pr.id);
    for (const l of agentListeners) l(agentState);
    return { ok: true };
  }
  // The mock keeps a card aside until you bring it back: nothing on its PRs changes by itself.
  if (action.type === "notNow" || action.type === "bringBack") {
    const { [action.prId]: _dropped, ...rest } = agentState.setAside ?? {};
    agentState = { ...agentState, setAside: action.type === "notNow" ? { ...rest, [action.prId]: "mock" } : rest };
    for (const l of agentListeners) l(agentState);
    return { ok: true };
  }
  if (action.type === "enqueue") {
    const pr = snapshot.pullRequests.find((p) => p.id === action.prId);
    if (!pr) return { ok: false, error: "That PR is not on the dashboard any more." };
    const lacks = agentState.noCheckout?.includes(pr.id) ?? false;
    if (lacks && !action.clone) return { ok: false, error: `${agentState.idle[pr.id] ?? `${NO_CHECKOUT_WHY}${pr.repo}`}.` };
    // Cloned: every PR of the repository has a checkout now, and the plan no longer waits on it.
    if (lacks) {
      const left = (agentState.noCheckout ?? []).filter((id) => snapshot.pullRequests.find((p) => p.id === id)?.repo !== pr.repo);
      agentState = { ...agentState, noCheckout: left, idle: { ...agentState.idle, [pr.id]: "Nothing for the agent" } };
    }
    const rank = action.before ? rankBefore(items.filter((i) => i.state === "queued"), action.before) : undefined;
    items.push({
      ...(rank !== undefined ? { rank } : {}),
      runId: crypto.randomUUID(),
      key: `${pr.id}|review|${pr.headOid}|asked`,
      prId: pr.id,
      prNumber: pr.number,
      repo: pr.repo,
      url: pr.url,
      title: pr.title,
      hostLabel: pr.hostLabel,
      scenario: "review",
      mode: "shadow",
      state: "queued",
      headline: "Queued: review (asked by you)",
      queuedAt: at,
    });
  } else {
    const it = items.find((i) => i.runId === action.runId);
    if (!it) return { ok: false, error: "That run is gone." };
    const running = agentState.running.find((r) => r.runId === action.runId);
    switch (action.type) {
      case "skip":
        Object.assign(it, { state: "done", headline: "Dismissed", finishedAt: at });
        break;
      case "retry":
      case "reviewAnyway":
        Object.assign(it, { state: "queued", scenario: "review", headline: "Queued: review (asked by you)", queuedAt: at, output: undefined });
        break;
      case "startNow": {
        // Main's own checks, in short: a queued run only, the run limit, one run per PR. The agent stays paused.
        if (it.state !== "queued") return { ok: false, error: "Only a queued PR can be started — this one has started or finished." };
        if (items.some((i) => i.prId === it.prId && i.state === "working")) return { ok: false, error: "The agent is already on this PR." };
        Object.assign(it, { state: "working", startedAt: at, headline: "Reviewing" });
        agentState.running = [...agentState.running, {
          runId: it.runId,
          paused: false,
          recent: [],
          progress: { sessionId: null, steps: [], pendingCreates: [], activity: null, lastText: null, toolCalls: 0, rateLimit: { status: "allowed", resetsAt: null }, backgroundTasks: 0, result: null },
        }];
        break;
      }
      case "pause":
      case "resume":
        if (running) running.paused = action.type === "pause";
        break;
      case "stop":
      case "takeOver":
        agentState.running = agentState.running.filter((r) => r !== running);
        Object.assign(it, {
          state: "done",
          headline: action.type === "stop" ? "Stopped by you" : "You took it over in Claude",
          finishedAt: at,
          worktree: "/tmp/x",
        });
        break;
      case "hint":
        if (running) running.recent = [...running.recent, { at, text: `You: ${action.text}` }];
        break;
      case "continue":
        break;
      case "moveQueued": {
        const rank = rankBefore(items.filter((i) => i.state === "queued" && i !== it), action.before);
        if (rank === undefined) delete it.rank;
        else it.rank = rank;
        break;
      }
      case "dispute":
        it.disputes = { ...(it.disputes ?? {}), [String(action.replyTo)]: action.choice };
        break;
      case "answer":
        Object.assign(it, { state: "queued", resumeSession: true, answer: action.text, headline: "Queued: going on with your answer", finishedAt: undefined });
        break;
      case "publish":
        if (!it.plan) return { ok: false, error: "Nothing prepared to publish." };
        Object.assign(it, { state: "done", published: true, headline: "Published: request changes, 1 inline comment, 1 reply", finishedAt: at });
        agentState = { ...agentState, acceptedUnchanged: agentState.acceptedUnchanged + 1 };
        break;
      case "push":
        if (!it.drive) return { ok: false, error: "There is nothing to push." };
        Object.assign(it, { state: "done", pushed: true, headline: `Pushed ${it.drive.commits.length} commits`, finishedAt: at });
        break;
      case "merge":
        Object.assign(it, { state: "done", headline: `Merged (${action.method ?? it.mergeMethod ?? "squash"}), branch deleted`, finishedAt: at });
        items.push({ ...it, runId: crypto.randomUUID(), key: `${it.prId}|afterMerge|x`, scenario: "afterMerge", state: "queued", headline: "Queued: the Jira dry run", queuedAt: at });
        break;
      case "reapprove":
        Object.assign(it, {
          state: "done",
          published: true,
          headline: it.scenario === "reask" ? `Asked ${it.reapproval?.logins.join(", ")} again — only the base changed` : `Approved again — only the base changed since ${it.reapproval?.oldHead.slice(0, 7)}`,
          finishedAt: at,
        });
        break;
    }
  }
  agentState = { ...agentState, items };
  for (const l of agentListeners) l(agentState);
  return { ok: true };
}

/** As main pushes a forced poll's snapshot to the window: a fresh copy, so React sees the change. */
const snapshotListeners = new Set<(s: typeof snapshot) => void>();

const api: PrManagerApi = {
  getDashboard: async () => {
    // `?loadMs=8000`: a first poll as slow as a real one; `&loadFail=1` ends it with an error.
    const query = new URLSearchParams(window.location.search);
    const wait = Number(query.get("loadMs") ?? 0);
    if (wait > 0 && performance.now() < wait) await new Promise((r) => setTimeout(r, wait - performance.now()));
    if (query.has("loadFail")) return { ok: false, kind: "transient", error: "No data available yet." };
    return { ok: true, snapshot };
  },
  refresh: async () => {
    // `?refreshMs=4000`: a poll as slow as a real one, to watch the Refresh show.
    await new Promise((r) => setTimeout(r, Number(new URLSearchParams(window.location.search).get("refreshMs") ?? 0)));
    if (readOnNextPoll.size > 0) {
      await new Promise((r) => setTimeout(r, 4000));
      for (const p of snapshot.pullRequests) {
        if (readOnNextPoll.has(p.id)) Object.assign(p, { hasUnaddressedReviewFeedback: false, reviewFeedback: [], canBeMerged: !p.isDraft && p.ciState !== "failure" && !p.hasConflicts });
      }
      readOnNextPoll.clear();
    }
    const fresh = { ...snapshot, pullRequests: snapshot.pullRequests.map((p) => ({ ...p })) };
    for (const l of snapshotListeners) l(fresh);
    return { ok: true, snapshot: fresh };
  },
  getConfig: async () => ({
    ok: true,
    config: {
      pollIntervalSeconds: 60,
      hosts: [
        { label: "GitHub", repos: ["acme/widgets"] },
        { label: "GHE", repos: ["corp/widgets"] },
        { label: "Upsource", repos: [] },
      ],
      trackComments: true,
      claudeEnabled: true,
      claudeDesktop: true,
      codexAvailable: true,
      uiStyle: settings.uiStyle,
      highlightDrafts: settings.highlightDrafts,
    },
  }),
  markSeen: async () => {},
  setIgnored: async () => {},
  openExternal: async () => {},
  getReviewReadiness: async (id) => {
    const pr = snapshot.pullRequests.find((item) => item.id === id);
    return {
      sha: pr?.headOid ?? null,
      copilot: { state: "absent" },
      ci: { state: "pending", checks: [{ name: "Build", state: "pending" }, { name: "Tests", state: "canceled" }] },
    };
  },
  getSettings: async () => settings,
  saveSettings: async () => ({ ok: true }),
  setTheme: async () => {},
  setUiStyle: async (style) => {
    settings.uiStyle = style;
  },
  getGhStatus: async () => ({ installed: true, hosts: [{ hostname: "github.com", label: "GitHub", authenticated: true }] }),
  // A site is set so the issue-key badge renders in mock mode; openExternal is a
  // no-op above, so clicking it stays inert.
  getJiraStatus: async () => ({
    // Still configured in both auth scenarios: a set-up source that stopped
    // working keeps the grouping; the banner reports it.
    configured: true,
    twg:
      jiraAuth === "twg"
        ? { state: "signed-out", message: "Not signed in" }
        : jiraAuth === "token"
          ? { state: "not-installed" }
          : { state: "signed-in", account: "Mock User" },
    signInSource: jiraAuth === "token" ? null : jiraAuth === "twg" ? "token" : "twg",
    hasConfig: true,
    hasEmail: true,
    hasToken: true,
    baseUrl: "https://example.atlassian.net",
    encryptionAvailable: true,
  }),
  setJiraToken: async () => ({ ok: true }),
  getUpsourceStatus: async () => ({
    hasConfig: true,
    baseUrl: "https://upsource.example.com",
    hasToken: true,
    encryptionAvailable: true,
  }),
  setUpsourceToken: async () => ({ ok: true }),
  twgLogin: async () => ({ ok: false, error: "Not available in mock mode." }),
  getAppVersion: async () => "dev",
  launchClaude: async () => ({ ok: false, error: "Not available in mock mode." }),
  launchClaudeGroup: async () => ({ ok: false, error: "Not available in mock mode." }),
  getClaudeSessions: async () => CLAUDE_SESSIONS,
  getPublishAllowRule: async () => ({ ...MOCK_PUBLISH_RULE, state: mockPublishRulePresent ? "present" : "absent" }),
  addPublishAllowRule: async () => {
    mockPublishRulePresent = true;
    return { ...MOCK_PUBLISH_RULE, state: "present" };
  },
  focusClaudeSession: async () => ({ ok: false, error: "Not available in mock mode." }),
  onClaudeSessions: () => () => {},
  copyText: async () => {},
  getStaleJiraTask: async (prId) => {
    const found = snapshot.pullRequests.find((p) => p.id === prId);
    if (!found?.issueKey) return { ok: false, error: "No Jira key in this PR's title or branch." };
    return {
      ok: true,
      task: {
        key: found.issueKey,
        summary: found.issueSummary,
        status: "In Progress",
        statusCategory: "indeterminate",
        subtaskCount: 2,
        transitions: [
          { id: "11", name: "To Do", toStatus: "To Do", toCategory: "new", resolutions: [], resolutionRequired: false },
          { id: "31", name: "Code review", toStatus: "Code Review", toCategory: "indeterminate", resolutions: [], resolutionRequired: false },
          {
            id: "41",
            name: "Close",
            toStatus: "Closed",
            toCategory: "done",
            resolutions: [
              { id: "10000", name: "Done" },
              { id: "10001", name: "Won't Do" },
              { id: "10002", name: "Duplicate" },
            ],
            resolutionRequired: true,
          },
        ],
      },
    };
  },
  closeStalePr: async (_prId, options) => ({
    ok: true,
    prClosed: true,
    jira: options.jira.action === "keep" ? null : { ok: true, message: `Task: ${options.jira.action} (mock).` },
  }),
  getWeather: async () => WEATHER,
  locateForWeather: async () => {
    WEATHER = { state: "ok", kind: "clouds", place: "Your location", temperatureC: 7, fetchedAt: Date.now(), fromLocation: true };
    return { outcome: "granted", weather: WEATHER };
  },
  forgetWeatherLocation: async () => {
    WEATHER = { state: "off" };
    return WEATHER;
  },  getWhatsNew: async () => null,
  dismissWhatsNew: async () => {},
  // `?styleOffer=1` previews the one-time "Try a new look" card.
  getStyleOffer: async () => styleOfferParam,
  dismissStyleOffer: async () => {},
  getDataCopy: async () => DATA_COPY,
  showDataCopy: async () => {},
  onSnapshot: (listener) => {
    snapshotListeners.add(listener);
    return () => snapshotListeners.delete(listener);
  },
  onConfigError: () => () => {},
  onUpdateStatus: () => () => {},
  onNotifySound: () => () => {},
  onOpenSettings: () => () => {},
  onRefreshRequest: () => () => {},
  onFindRequest: () => () => {},
  onViewModeRequest: () => () => {},
  reportViewMode: async () => {},
  getAgentState: async () => agentState,
  agentAction: async (action) => mockAgentAction(action),
  revealAgentLog: async () => {},
  onCheckDiagrams: () => () => {},
  diagramsChecked: async () => {},
  onAgentState: (listener) => {
    agentListeners.add(listener);
    return () => {
      agentListeners.delete(listener);
    };
  },
  onAgentShowBoard: () => () => {},
  onAgentOpenCompanion: () => () => {},
};

(window as unknown as { api: PrManagerApi }).api = api;
