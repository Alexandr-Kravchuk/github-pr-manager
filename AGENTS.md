# Architecture: Electron desktop app

PR Dashboard is an **Electron** desktop app (not a web server). It is per-user
and single-identity: it reads GitHub tokens from the `gh` CLI you are already
signed into — no OAuth, no stored credentials.

Three layers:

- **main** (`src/main`, Node / CommonJS) — window + lifecycle, the poller, IPC
  handlers, settings (`userData/settings.json`), `gh` token resolution, the tray
  icon (`tray.ts`), and auto-update (`electron-updater`). Window teardown runs
  through the tray controller (`createTrayController`), which owns the icon *and*
  the close decision together so they can't drift: close hides only while the
  `closeToTray` preference is on **and** an icon really exists (a tray that
  failed to appear must keep close quitting, or the window hides with nothing to
  restore it). The quit latch is set from every exit signal the platform gives —
  `before-quit`, the native autoUpdater's `before-quit-for-update` (macOS
  quitAndInstall closes windows before `before-quit`), and the window's
  `session-end` (Windows shutdown/logout never emits `before-quit`) — and is
  re-armed state-based when the window is next shown, never by racing the quit
  pipeline's event timing. `before-quit-for-update` and the app menu's
  "Restart PR Dashboard" (`quitRuns.restart()`) also set the `keepRuns`
  latch in `main/quit-runs.ts` (`createQuitRuns`), so `before-quit` stops
  the agent with `keepRuns` — see "A run outlives an update or a Restart". The icon's `click`/`double-click` handlers are
  registered **only off macOS**: macOS emits `click` while it is already opening
  the context menu, so on darwin they reopened the window on any click on the
  menu bar icon, bypassing the "Open PR Dashboard" item; there the menu is the
  only way back in. Both branches are pinned in `tests/run-tests.cjs` with a
  `process.platform` override. `main.ts` only injects the live actions (focus /
  quit / hide, with a leave-fullscreen-first hide for macOS); the three-way
  close decision is unit-tested in `tests/run-tests.cjs` against a mocked
  Electron, and the wiring registrations are asserted on the compiled `main.js`.
  While the PR agent is on (and Settings › Agent › Companion keeps its tray
  state), the tooltip and the menu also carry the agent: its one line
  (`agentTrayLine`), "Show agent" (the window with the companion popover, or
  the Board when the header chip is off) and "Pause agent" / "Resume agent".
  `setAgent` rebuilds the menu only when that line changed — a run reports a
  step per tool call — and `main.ts` feeds it from the throttled agent push
  *before* that push's visibility gate, since a hidden window is exactly when
  the tray is the only place to look. Close-to-tray makes hidden-but-alive the app's *normal* idle state, so the
  "no always-running animation in the renderer" rule below applies with extra
  force — a hidden renderer with an `infinite` animation burns CPU invisibly,
  and snapshot pushes are already gated on window visibility for the same
  reason.
- **shared** (`src/shared`, Node) — domain logic used by main: `github.ts`
  (GraphQL query + mapping), `state.ts` (seen-state), `config.ts` (gh tokens +
  settings validation), `types.ts` (domain types **and** the renderer↔main
  contract). The renderer imports **only types** from here — never a value
  import, since these modules use `node:` builtins. **The deliberate exceptions**
  are `shared` modules kept strictly free of `node:` builtins (importing no
  module that uses them) so the renderer can value-import them: `notify.ts`
  (`DEFAULT_NOTIFICATION_SETTINGS`, the single source of truth for notification
  defaults), `pr-filter.ts` (the whole view-filter layer: the reveal gate, the
  filter pipeline and the chips' facet counts — the six `SOURCE_CHIPS`
  (`Needs attention`, `Failing CI`, `New comments`, `Ready to merge`,
  `No reviews yet`, `Stale`) are OR-ed **sources**, and role / host / author / search /
  `Hide my approvals` / the reveal gate narrow whatever union they produced
  (the reveal gate: `Drafts` and `Ignored` add their category, an ignored
  draft being `Ignored`'s alone; each chip's `only` half, `revealOnly`, shows
  that category alone instead — one at a time, persisted with the view prefs
  through `parseRevealOnly`, counted by `Clear filters`, and the chip stays
  on screen while it is on, the other one too;
  author is an exact login set by clicking an author in any view, through
  `AuthorFilterContext` and `AuthorButton`, transient like search and shown as
  a chip that switches it off);
  they were AND-ed until a pair like attention + mergeable turned out to show
  nothing and to disable the second chip through its own 0 badge, which is why
  `sourceFacetCount` is blind to the sibling sources; `roleFacetCounts` badges
  the role switch's five segments in one pass, since role is a plain AND gate;
  the `To review` segment is not the `reviewer` role but `isAskedOfMe` — a
  review asked of you (the role, which a re-request sets again, or your change
  request after the author acted, `myReReviewDue`), a draft only behind the
  `Drafts` chip like in every segment (`isReviewDue`, the same minus drafts,
  is what the Board, the agent and the group launches act on); a PR that came
  back to you only through new comments or a push (`returnedToMe`) stays under
  `Reviewed`, so this is narrower than the `myReview` signal the
  `review-purple-prs` routine takes, and `Hide my approvals` uses the same
  "asked of you" test; `Reviewed` is the `reviewed` role minus that test and
  minus your own PRs, so a re-requested PR is listed under `To review` only and
  a reply in your own PR's thread — a "Commented" review that
  `reviewed-by:@me` matches — does not put it there; `Team` is
  `isAskedOfMyTeam` — `teamRequests` names a team of yours, your own PR
  aside — and overlaps the others. GitHub drops a team's request, and the PR
  from `team-review-requested:`, the moment any member reviews, so
  `fetchHost` takes the host's remembered requests (`TeamRequestMemory`, PR id
  → teams; every PR found now plus the latest `MAX_REMEMBERED_TEAM_PRS` of the
  rest), reads the ones no search listed by id in a read of their own —
  best-effort like the team searches, since a node GitHub refuses (SAML, an IP
  allow list) fails a whole `nodes(ids:)` read and would otherwise fail the host
  on every poll; `readRememberedTeamPrs` reads a failed chunk again PR by PR,
  forgets one that fails while others of its chunk read (`refused`) and keeps,
  unlisted, a chunk that fails whole (`unread`) — lists such a PR with no role
  at all (passive for
  `needsAttention`, like a PR you only reviewed), and forgets it once it
  closes, turns out yours or leaves the host's repos; a team you left goes
  once the team list was read (`keepTeams`). The poller keeps that memory per
  host in `userData/team-requests.json` (`main/team-requests.ts`), rewritten
  only when its PRs or teams change (`sameTeamRequests`), not for `seenAt`.
  A request GitHub dropped before any poll saw it (a teammate reviewed while
  the app was closed) is found through the teammate's review, which keeps the
  team it was made for (`onBehalfOf`, what GitHub's Reviewers box nests the
  reviewer under): once per `DROPPED_TEAM_SEARCH_MS` (10 min) per host,
  `findDroppedTeamRequests` runs an `ISSUE_ADVANCED` search per
  `DROPPED_LOGINS_PER_SEARCH` (10) members of your teams for the open PRs they
  reviewed (`teammatesReviewedQuery`: logins and repos — on an `allRepos`
  host your teams' orgs — each OR-ed in parentheses; the classic search reads
  `OR` as a word and finds nothing), and on a server without advanced search
  one search per member, one request each (GHE answered them aliased into one
  request with a 502), five at a time (`DROPPED_FALLBACK_PARALLEL`). It reads each PR's `reviews`, not `latestReviews`: a
  teammate's later reply in a thread is their latest review and names no
  team. What it finds joins the memory as remembered entries
  (`addTeamRequests`), under the 50-PR cap — as "found now" a search past
  the cap listed more PRs than the next poll kept. Teams over
  `MAX_DROPPED_TEAM_SIZE` are skipped: an org-wide group like all GitHub
  users, whose hundreds of members hit GHE's secondary rate limit),
  `issue-key.ts` (the Jira issue-link builder used by `PrCard.tsx`),
  `hotkeys.ts` (the F5 refresh
  decision and the forced-refresh cooldown shared with CmdOrCtrl+R and the
  header button), `pr-group.ts` (which Jira key a PR clusters under and what
  the heading above that cluster says — `"KEY · Summary"`, or the bare key when
  Jira resolved none; it lives here rather than as closures in `App.tsx` so the
  rendered heading is unit-tested without a DOM; "by parent task" clusters by
  the Jira hierarchy through `parentGroupKeys` — a task's PR, its subtasks' PRs
  and a parentless task's PRs land together under the cluster's top key; a
  subtask whose task has no PR of its own still reaches the epic, because the
  Jira enricher looks one level above a subtask's task (`grandparentKey`), and
  the card then names that skipped task (`hiddenParentOf`); `groupPrs` builds
  the whole grouping — Group by plus the header's optional "then by" split, a
  subgroup level shown only when it yields two or more subgroups, its parent
  keys read from the whole list, collapse keyed by `id` (`<group>›<key>`); the
  header has one Grouping select for both levels — "then by" is its "Then by"
  section, so a narrow window's header does not wrap — plus `orderStacks`, which
  keeps the PRs of one native GitHub stack together bottom-first in the
  Roomy/Compact list — and so a hand-made stack, where each PR is opened on
  the previous one's head branch: `basePrIndex` maps a PR to the listed PR
  whose head is its base (same host and repo), the card's umbrella then reads
  "on #N" and opens that PR — hovering it outlines that PR's card
  (`components/linked-pr.ts` toggles `.pr-linked` on its `data-pr-id` root, a
  class rather than React state so a hover does not re-render the list), and
  when that card is not on screen — scrolled away (the band under the sticky
  header counts, `linkedPrPlace`), filtered out or in a collapsed group —
  `BasePrMarker` hangs a preview of the PR under the marker instead — the tile's `↳` carries the number, and the map is
  built from the whole snapshot (`BasePrContext`) so a filter cannot hide the
  base's number; GitHub merges a stack bottom-up only yet reports the PRs
  above the bottom as `CLEAN`, so `canBeMerged` in `github.ts` is gated on
  `blockedByStack` and `prSignal` paints such a PR amber, not green; in the
  same way an approval that branch protection does not accept — GitHub still
  says `REVIEW_REQUIRED` with a `BLOCKED` merge state, typically while the code
  owners have not approved — sets `requiredReviewPending`, which keeps
  `canBeMerged` false, the accent off green (grey on your own PR) and turns the
  card's review pill amber; a merge order only the description states
  ("Merge after #4620", "Depends on owner/repo#12", "Blocked by <PR URL>" —
  `parseDependencies` in `shared/pr-dependency.ts`, Node-free, which skips
  comments, code, negations and other hosts) does the same while a PR it names
  is open (`waitsForPrs`, set by `resolveDependencies` for the poll and for the
  agent's re-read before a merge alike: PRs the search listed are open, the rest
  are read in one request, a failed read keeps them open; it only ever takes
  `canBeMerged` away) — GitHub calls such a PR CLEAN, so creatio-ui#4618 showed
  "Ready to merge" while its own description said #4620 first. The body is
  read in the hydrate but never kept on the PR; the card's "⏸ Waits for #N"
  pill (`WaitsForBadge`), the agent's idle reason and the Board's hold
  (`MERGE_HOLDS`' `dependency`, first) name it; an order not to merge yet
  ("Do not merge this before the release is out" — `parseMergeHold` in the same
  file, only at a sentence's start and only about this PR) sets `mergeHold`,
  which takes `canBeMerged` away until the description no longer says it, and
  shows as the card's "⛔ Needs a new clio release" pill (`MergeHoldBadge`; the
  hold in short, `mergeHoldSummary`, the description's words on hover), before the
  red check that may only guard it (clio-knowledge#469); one that names nothing
  but PRs ("until #12 is merged") is read as a merge order instead. Each PR
  either sentence names is a link (`BlockerLink`) with the umbrella marker's
  hover — the card outlined, or a preview (`LinkedPrMarker`, shared with
  `BasePrMarker`); one the searches did not list, merged ones included, is
  previewed from `blockerPrs`, read in the same request as the merge order; a host
  whose schema has no `stack` field is read again without it and remembered for
  the app run. The stack badge and Claude split buttons use `useAnchoredMenu`
  and portal their menus to <body> so table cells cannot clip them. The menu
  opens above its button when it needs more space and scrolls within the
  window when neither side fits), `view-mode.ts` (the four
  display variants behind the header's Finder-style switch — `roomy` cards,
  `cozy` table, `compact` tiles, `board` (the PR agent's work by state) — with
  the guard that validates the persisted
  choice and the two predicates App.tsx gates grouping and the sort dropdown on),
  `pr-table.ts` (the Cozy table's twelve columns — the Agent one only while the
  PR agent is on (`visibleColumns`) — and its ordering: a comparator
  per column, always ascending in terms of what the cell SHOWS, plus what a
  header click does) and `claude-launch.ts` (the opt-in "start Claude on this
  PR" button: which prompt a PR's state picks — blocked → drive, review due →
  review, own mergeable → close, else the bare link — plus the shell quoting;
  the renderer imports it for the tooltip, while finding the checkout by git
  remote — in the projects folder, or with none set in the usual places
  (`checkoutRoots`: `~/Projects`, `~/source/repos`, `~/src`, `~/code`…, so a
  fresh install finds clones it was never told about — under your home only,
  never a drive root's `C:\Projects`, which any user of the machine may
  create and plant a "checkout" in for the agent to run git in) —
  live in `main/claude-launch.ts` and opening the terminal in
  `main/terminal.ts`, and the
  renderer sends only the PR id (plus a picked kind and an in-terminal
  boolean) so nothing it supplies reaches the shell; while Settings open
  sessions in Claude Desktop the menu also offers "Review in terminal"
  (`claudeMenuItems`), which opens the default terminal instead — with a
  terminal chosen, "Review" already does that, so the item is hidden. A
  card's launch on a repository with no checkout offers to clone it
  (`cloneTarget`: the folder Settings › Claude names for it, else
  `<projects root>/<name>`, never a folder that holds something else); the
  refusal carries `clone`, the renderer asks, and only a yes (a boolean over
  IPC) clones — a full clone, hooks off, signed in through gh for that one
  command (`userCloneArgs`) — and starts the session in it. The agent's own
  clones are blobless with no working tree, never reused for this. New
  Claude Code sessions launched from a PR card in a terminal pass `--brief`
  to enable `SendUserMessage`. Group launches and session resumes use their
  existing commands. The card's menu also has "Explain visually" (`explainVisual`):
  Claude explains the PR through `pr-first-look`, then draws that explanation
  with the `visual-explainer` skill into the Downloads folder. The skill draws
  through the Codex CLI, so the item is shown only while `codex` is on PATH
  (`needsCodex`, like Review with Codex) and main refuses it without one. It
  is kept apart from Explain, which stays quick and needs no Codex. A
  Jira-key group heading also has a split Claude button beside its PR count
  with two group launches — "Explain all" (one session that explains the
  group's open PRs together, no letter) and "Review all" (a parent session
  that starts one nested session per PR awaiting your review through Claude
  Desktop's `start_session` tool and sums their reports up; nesting only
  exists in Desktop, so with a terminal the item is disabled and says why).
  "Review all in Codex" opens one Codex Desktop draft using the same
  `isReviewDue` filter across the entire group. After the user sends the
  draft, the parent runs `codex-review-coordinator.ts` (copied as a standalone
  Node script beside the temporary `assignment.json`). Each `dispatch` call
  renders one review prompt from its PR, checkout when found, and the verbatim
  shared publication rules (`codexGroupReviewInstructions`).
  Each subagent reviews read-only, then submits the event matching its
  strict verdict if that opt-in is on, else reports the open question to the
  parent and stops. Its result carries `strictVerdict` (the skill's own, or
  derived from the findings when Codex's skill gives none) and
  `openQuestions`, which `reconcile` checks; the parent asks the user those
  questions and posts the event the user picks. If the head changed
  or the reviewer already reviewed it, the subagent skips publication.
  The parent runs `reconcile` on `results.json` before summarizing. A complete
  batch has one result per assigned PR with a full head SHA, findings, verdict,
  and either a formal review link or a chat-only reason. The deep link carries
  paths to the assignment and script, so it stays short for large groups.
  All three send only the kind, the key and the PR ids; main picks the PRs again
  (`groupLaunchPrs` — review takes `isReviewDue` only, so never your own PR,
  and Claude's Review all leaves out a PR whose head the agent already gave
  its verdict on (`agentGaveVerdict`), while Codex's keeps it as a second
  opinion)
  and runs in the checkout of the repository most of them belong to; Review
  all also names, for each PR from another repository, that PR's own
  checkout (`in <folder>:`, started through `start_session`'s `cwd`), since a
  review in a foreign folder loads that folder's CLAUDE.md as its rules and
  searches the wrong code. The parent passes the saved publication permission
  verbatim to each Claude review session via `{permission}`, and is told
  that statement's "you" is that session, never the parent itself. Single and group
  review launches in Claude and Codex share two explicit opt-ins under Settings →
  Integrations → Claude: Approve (on when its setting is missing) and Request
  changes (off). Saved values are preserved. The verdict is the review skill's
  own (ENG-110648): the prompt holds no copy of its rules and lets the session
  publish only the event that matches the workflow's `strictVerdict` when its switch
  authorizes it, an APPROVE only while the workflow calls the review
  `eligibleToApprove` (a held approval, e.g. `needs-human`, is a needs-check).
  `needs-check`, or a verdict whose switch is off, posts nothing
  on its own: the session asks the user, as the skill says for needs-check
  (verify now / ask the author / decide), and once every answer is in posts
  the one event the skill builds from them; a Codex group subagent hands that
  question to its parent. A PR agent review publishes through the wrapper, so
  on needs-check the workflow records nothing and returns
  `deferredForQuestion` (1.7.253): the session puts the skill's questions in
  its result's `asks` with `deferred: true` (`DEFERRED_RULE` in
  `orchestratorRules`); `parseRunResult` keeps such asks yours instead of
  moving them to `authorQuestions`, the run stays in `needsYou` ("Your call:
  N questions before the review is posted"), and your answers resume it to
  record that one event. The former "review comments with inline findings" switch
  (`autoCommentReviews`) is retired (`RETIRED_SETTINGS_FIELDS`). A review needs
  creatio-development 1.7.254 or later in every install the registry lists
  (`MIN_REVIEW_PLUGIN`, `reviewPluginError` in `main/agent/plugins.ts`): the
  PR agent fails such a run before a session starts, and a Claude Review or
  Review all launch is refused with the reason (Codex runs its own skill and
  is not checked, so `CODEX_READ_ONLY_REVIEW` keeps one fallback: with no
  `strictVerdict` from the skill, approve needs no Blocker and no Major of any
  confidence, request-changes a Blocker or a Major not marked low-confidence,
  and the rest is needs-check). Your own PRs and drafts carry
  no publication permission (`reviewConsentFor`, also used for Review all).
  Every launch keeps the review itself read-only. Claude uses `dryRun: true`
  (`REVIEW_STEP_DRY_RUN`, which says that the workflow computes and the
  session publishes, since "dry run" beside rules on what to post read as a
  contradiction), on a PR you already reviewed too: the workflow's lenient
  re-review may approve since 1.7.252, so the full chat review that used to
  stand in for it (`REVIEW_STEP_CHAT`) is gone. Review all puts the
  dry run on each PR's own prompt in `{prompts}` and only the publication rules in `{permission}`;
  a custom template without `{prompts}` keeps the dry run there. Codex uses its installed `creatio-code-review` skill
  (`CODEX_READ_ONLY_REVIEW`). The session checks the head again before
  reporting or publishing. If it moved, a single review or Claude group
  review checks the new head again. Publication is bound to the verified SHA with `commit_id`
  and skips duplicate reviews on that head. A Claude session posts an event a
  switch authorizes through the app's publish wrapper, never a raw `gh api`
  call, and an event the user picks through its confirm entry point (below): on clio-knowledge#388 Claude Code's auto mode refused
  `gh api -X POST …/reviews` with no reason, and no allow rule can pin a
  `gh api` call down. The wrapper (`main/review-publish.ts`, run as
  `agent/launch-publish.js`) sits at one plain path the user owns —
  `~/.prd-dashboard/review-publish/bin/pr-review-publish.sh`, else
  `<real temp>/prd-review-publish/…` — in folders made 0700 (on macOS a
  folder that is not the user's own or that others can write is skipped),
  both its files
  written to a fresh file (`wx`) and renamed into place, since the rule
  allows that path for good. Every launch rewrites it and adds the launched
  PRs to `launches.json` beside it, each with the events its switches allow
  (`consentedEvents`: APPROVE and REQUEST_CHANGES behind their switches,
  never COMMENT — the allow rule asks no one). Beside it sits
  `pr-review-confirm.sh` (`confirmWrapperPath`), the same script started with
  mode `confirmed` instead of `auto` (`PublishMode`, written into the script
  before the session's arguments, so a session cannot choose it): no allow
  rule matches it, so Claude Code asks the user before each call, and it
  posts the event the user picked, a needs-check COMMENT included, with every
  check below but the switches. Both are written for every Claude review
  launch on a PR that may get one (`mayPublishReviews`); the allow rule goes
  with the launch only while a switch is on. It takes only `review OWNER/REPO NUMBER FILE`, only
  for a PR launched in the last day (`LAUNCH_TTL_MS`, checked by the wrapper
  itself), only with a `commit_id` and an event that PR's latest launch
  allowed and that the switches still allow — the wrapper reads
  settings.json again on every call (`currentEvents`, through
  `validateClaude`; an unreadable file allows nothing), so a switch turned
  off takes effect at once — checks the JSON with `parseReview`, then: reads
  the PR's head (refused unless it is the reviewed `commit_id`) and its files,
  turns each comment into the diff position GitHub takes
  (`shared/review-positions.ts`: a file line of the commit, `side` RIGHT for a
  new line, LEFT for a removed one — a LEFT on an unchanged line is placed as
  RIGHT under its new number, the side and line GitHub reads it back with —
  from the file's own patch, the line just
  below the first hunk header being position 1 and each later header counting
  as one; a line outside the diff, a `start_line` range or a
  comment with no line is refused and nothing is posted; the file list is
  read to GitHub's 3,000-file cap, and a path past it is refused as such, not
  as unchanged; `patchPositions` is also what the agent's `diffLinesOf`
  reads, so the two publish paths agree on which lines are in the diff), reads the head again
  (a push between the two reads would put the positions on another diff than
  `commit_id`'s), posts one unsigned review to that PR's host with `gh api` —
  each comment as `{path, body, position}`, so the wrapper decides the place
  and can check it: GHE reports neither line nor side back
  (creatio-playwright-tests review 270856267: `line: 264` of an added file
  stored as `original_position: 264`, `line: null` — on its target, since an
  added file's line L is position L) — and
  gh runs with a 64 MiB `maxBuffer`, since a page of 100 files with their
  patches can pass Node's 1 MiB default. On a refused post gh's answer goes
  to stdout with its exit status. It then reads the review's comments back and checks
  each one's path, position and, where GitHub reports them, line and side
  (`checkLanded`). A mismatch exits 1 and names the comments; the post is not
  retried. Unlike the PR agent's `capture.ts`, which only records. It narrows
  the classifier's call to what
  your switches allow; it is no sandbox against a session that edits
  `launches.json` itself. The brief names it (`postThroughWrapper`,
  capital placeholders since a Windows launch refuses `<`/`>`) and says to
  report in chat, never post another way, when the wrapper is refused. The
  user sees the whole brief at every launch, so it holds only what the session
  must know before its first call — the wrapper's own refusals explain the
  rest — and a test caps its length.
  `publishAllowRule` is its one rule, `Bash(<Git Bash path> *)`: a terminal
  launch passes it as one `--allowedTools=<rule>` token (the option takes
  any number of values, so with a space the prompt after it was read as a
  second rule and the session started without one); a Claude Desktop link carries no
  permissions, so Review all and Desktop launches need it in the user's
  `permissions.allow`. A Save with Claude launches and a publication switch on writes it into
  `<Claude config dir>/settings.json` (`main/claude-allow-rule.ts`) once —
  `ruleActionOnSave` reads the rule the app last added from
  `userData/claude-allow-rule.json`, so Approve being on by default still gets
  it on the first Save, and a rule the user took out by hand stays out — and
  one that turns Claude launches or both publication switches off takes it out:
  that rule only, at every root the
  wrapper may live in, other keys and the file's layout kept, a file that is
  not a JSON object left alone and reported (never with the parser's message,
  which quotes the file). Before each rename attempt the writer checks that the
  settings target and contents still match what it read. A failed removal
  stays pending for the next Save, and a warning keeps Settings open.
  Settings › Claude shows whether it is there, with "Add it now" once the
  launch and publication preferences are saved, and the rule to copy by hand (`claude:publishAllowRule`,
  `claude:addPublishAllowRule`, the same root a launch writes to). The brief
  tells the session to write the JSON with the Write tool and run the wrapper
  as the only command of its Bash call, since the rule matches it alone.
  Codex launches are unchanged. The PR agent reads the approval
  and change-request switches: in On, a
  review's APPROVE or REQUEST_CHANGES without its opt-in goes out as a COMMENT
  with a note (`consentHeld`, like a held approve — not a failure); an
  automatic APPROVE whose run's `prd-result` lists a Blocker or a Major, has
  no such block, or gives no findings list it could read in full
  (`findingsChecked`), goes out as a COMMENT too (`resultHold` from
  `resultApproveHold`, the same test as the Board's Approve; its note, label
  and headline name the reason — `findings`, or `unverified` when nothing
  says the review is clean, never "lists a Blocker" for a list left out), since the
  workflow's "approve (minor issues)" passes a low-confidence Major; an
  automatic APPROVE is bound to the commit its run reviewed (`approveHeadSha`
  in the publish context: one that names no commit gets that one as
  `commit_id`, since GitHub otherwise approves whatever the head is when the
  request lands; another commit, or none known, is a COMMENT); and an
  On re-approval without the Approve opt-in waits as an offer; a Publish or
  a re-approval you click is its own authorization (`currentReviewConsent` is
  passed only when `!byYou`). The scenario mode decides whether the agent
  posts at all, these opt-ins which verdict it may post. A default prompt is stored
  empty and an old default saved
  verbatim is read through `PREVIOUS_DEFAULT_PROMPTS`, so a changed default
  reaches every user who never edited it — the agent's prompts too
  (`toStoredSettings`, `PREVIOUS_DEFAULT_AGENT_PROMPTS`). Each
  prompt starts with `groupMarker(kind, key)`: the session scanner records it
  as the session's `groups` instead of binding the session to every PR it
  lists (a marker line counts even with no PR link, since a custom template
  need not list any; and a group session never holds a card through its
  folder's branch) — also once Desktop pauses it, through `groupsSeen`, which
  is kept in `userData/claude-group-sessions.json` so a dashboard restart
  does not hand a paused group session every PR Desktop bound to it — and the
  heading's button then shows that session's status in its kind's words
  (`GROUP_STATUS_TEXT`) and switches to it, like a card's button),
  `claude-sessions.ts` (which running Claude Code session works on which PR:
  a session counts when the user sent it the PR's link — only human prompts,
  never tool results, peer messages or task notifications, which quote PRs the
  session was never asked about — or when its folder is a checkout on the PR's
  head branch. A known checkout must match the PR's repository or the fork
  that owns its head. When several links point into the same repo,
  the title's exact Jira key or RND test case can distinguish a PR from a
  related one quoted in the session. A matching title key in the same repo
  can also find a session before it has a PR link there.
  `main/claude-sessions.ts` reads Claude Code's
  own live registry `~/.claude/sessions/<pid>.json` (skipping `spare` processes
  started ahead of the next session; a `kind: "bg"` session runs in the
  daemon's pty, so no terminal tab has its tty) plus each session's transcript
  incrementally, on a 5 s timer gated on window visibility like the snapshot
  pushes. Claude Desktop pauses idle sessions — stops the process, keeps the
  session — so its own records (`claude-code-sessions/*/*/local_*.json`:
  `isArchived`, the `prs` bound to it, `scheduledTaskId`) add those as
  `paused` and drop archived ones; routine runs are left out because one run
  touches every PR it drove. A turn that ends with a question and buttons
  (Desktop's "next step" box) leaves Claude Code's registry `idle`, so an idle
  or paused session whose record holds a `standingAsk` — on 2026-12-18 it was
  on exactly the sessions Desktop's sidebar marked "needs input" and gone from
  answered ones; the field is undocumented — is `waiting` (`hasStandingAsk`; a
  user message after it counts as the answer). A paused one keeps `stopped`,
  which the agent's refusal ("archive it first") reads. A question asked in
  prose only, or a ✋🏻 title, sets nothing and stays `idle`. A live routine run (`scheduledTaskId`) is bound
  instead to the PRs its subagents drive right now (`agentTraffic`: an `Agent`
  call's first PR link, or a `Workflow` call's `args.pr` — the review routine
  starts one workflow per PR — until its result or its task notification), shown
  `busy` while one works — the run itself sits idle waiting — and its button
  says "Routine". Those records are re-listed every 60 s and only
  the last 14 days are read — thousands pile up. While a session holds a PR, the Claude button's main part
  switches to it — Desktop through `claude://claude.ai/epitaxy/<hostSessionId>`,
  a CLI session through the iTerm2/Terminal tab on its tty. For a CLI inside
  tmux, the scanner matches the pane's tty to an attached client of that
  session, focuses the client's tab, then selects the pane through tmux. If
  there is no local tab to focus, it opens the configured terminal (Auto when
  Claude Desktop is selected) and attaches to that exact pane on its server.
  With two or more sessions on the PR or group the main part opens the menu that lists them
  instead, since its status can't say which one a click means; the menu is
  anchored on the whole split button — and launching a
  second one moves to the menu, since two sessions on one PR edit the same
  branch; for the same reason the PR agent starts nothing on such a PR — not
  its plan, not a run you ask for or answer, not one that waited in its queue
  while the session opened (`yourSessionOn` in `main/agent/index.ts`; its own
  run continued in your terminal counts, and so does one Desktop paused — it
  may be waiting for your answer — whose refusal says to archive it; the plan
  reads the same list and runs again whenever the list changes
  (`sessionsChanged`), or a PR whose session ended would keep its reason until
  the PR moved), and the Board offers no "Let the agent …" there
  (`OWN_SESSION_WHY` in `shared/agent-view.ts`); that reason is set only
  where the plan held a run back, so main also lists every PR a session of
  yours holds as `AgentState.ownSession` and the Board reads that — a green
  PR of yours read "waiting for reviewers" and its approval-feedback card
  offered the agent beside your session (creatio-ui#4729)),
  `settings-search.ts` (the Settings screen's tabs, which section sits on which,
  and the keywords its search box matches — every word of the query must hit a
  section's title or keywords; a setting whose label is missing there cannot be
  found, so extend its keywords when adding one), `host-status.ts` (the
  colour of a header host pill's dot — red on a failed fetch, amber on a spent
  or low GraphQL budget, green otherwise; the pills replaced the raw budget
  number and, with two or more hosts, the "All hosts" dropdown, since clicking a
  pill toggles that host's filter), `jira-status.ts` (how the renderer
  loads the Jira status: the cached answer first, a fresh `twg whoami` only
  while twg is still `checking` or on Check again, and every answer to a load
  that a later one replaced is dropped), `stale.ts` (long-open PRs: the
  `staleAfterDays` threshold — counted from `createdAt`, 0 is off — behind the
  poller's `isStale`, the `Stale` chip and badge, and the close dialog's rules:
  only your own stale PR offers "Close…", which closes it on GitHub and can move
  its Jira task back to To Do, close it as Won't Do or delete it. Workflows
  differ per project, so the dialog lists the transitions Jira offers and
  `suggestTransition` only preselects one. The close runs in
  `main/stale-close.ts` with every outside call injected: the renderer sends
  only the PR id and its choices, the PR is closed first and the task second,
  and a missing Jira token stops it before anything changes. Jira writes need a
  token with write scope — the read-only one the Jira section recommends gets a
  refusal that says so) and the PR agent's nine: `agent-explain.ts` (the
  Board in plain words — each card's owner (you, the agent, others, nobody),
  what is happening, what is needed from you, what to read, every button with
  what it does, and what comes next; `explainBoard` orders them; with Jira set
  up, Your-turn cards of one parent task (`parentGroupKeys`) that are equally
  ready (`rankOf`) sit together under the task's heading, at the place of the
  one waiting longest, and its cards at another readiness are only a "N more in
  KEY" link (`yourTurn` blocks): a one-click move never sinks under a review
  nobody started. The Board draws them as one flat keyed list, the frame slice
  by slice, since a card moved into a nested group would remount and lose a
  half-typed answer) and
  `agent-defaults.ts`
  (the Agent tab's defaults and bounds: off until switched on, then every
  scenario On — the settings the agent is run with day to day, so a fresh
  install works without a round of tuning; Shadow is a per-scenario choice
  and a merge is only ever offered. Self-review is the exception, Off: it
  usually doubles the self-review done while working on the task (the SDLC
  flow) at a review's cost. A drive a closed app cut short and
  `recoverInterrupted` takes up again goes through `enqueueAsked` but is no
  ask: its card reads "… again — the app closed while it ran" and its
  `run/queued` says `asked: false, recovered: true`; an automatic self-review
  is not taken up at all once self-reviews are off. Those defaults fill only settings with
  no agent saved at all: in saved ones a posting scenario's mode that is
  missing or unknown is Shadow (`validateAgent`), since falling back to On
  would post and approve under your name unchosen. Model and effort are per
  kind of run too (`runModels`, Settings › Agent › "Per kind of run"):
  `runModelFor` takes the kind's own, else the agent's `model`/`effort`, else
  Claude Code's default, and `run/started` logs what the run got. Every kind
  defaults to the agent's (the brief's Sonnet is unread: no briefs are
  written); an absent field reads as the
  default, a saved empty one as the agent's, and a model is a name only
  (`isModelName`: it goes on a command line). "Reviewers on Sonnet"
  (`sonnetReviewers`, on by default) adds `SONNET_REVIEWERS_RULE` to the
  rules of the runs that start the review workflow (`runsReviewWorkflow`: a
  review, a re-review, a self-review): the creatio-code-review workflow takes
  `reviewerModel: "sonnet"` and then runs each reviewer as the plugin's
  `<reviewer>-sonnet` agent, pinned in its frontmatter, since the Workflow
  runtime's `agent()` has no model option; a host env with
  `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` overrides that pin). "Small PRs: the
  whole review on Sonnet" (`sonnetSmallPrs`, on by default) replaces that
  rule with `SONNET_WORKFLOW_RULE` for a PR under the review limit
  (`isBigPr` false): the workflow's `model: "sonnet"` moves its context,
  synthesis and publish stages to Sonnet too (its `review-agent-sonnet`) —
  on 2026-11-25 a 54-line PR's review cost ~$8 on Opus, a dozen agents with
  the context stage alone at ~$2; `run/started` logs `workflowModel`),
  `agent-stream.ts` (a run's
  stream-json read into its plan — the `TaskCreate`/`TaskUpdate` list, or a
  skill Workflow's phases — and current activity), `agent-view.ts` (where a
  PR stands — `boardStage`: the column is whose move it is, the agent's
  (queued, working), yours (a move it prepared: Send review, Push N fixes,
  Your call, Merge, Draft a review, a run that failed — or GitHub's say-so with
  the agent not on it), the people you wait on, or done today; a run that asks
  nothing, stopped or taken over, is a note on its card. A PR whose review is
  asked of you again while your approval stands on its head and the author
  hasn't answered since (`approvalStands`) is not your move: it sits in Done
  with that line (`askedAgain`) and "Approve again" under its More — an
  `approveAgain` action on the PR, not an item: main reads the PR again and,
  only if that still holds at the same head, posts an APPROVE of that head
  with one line and the signature, logged as `run/approved-again`; a review
  you ask for that finds the same says "Already approved on this head".
  Asked again after a change request of yours on that same head, the
  re-review runs by itself (`planJobs`, once per head and request): the
  request is the author's "look again". A head gets one full re-review,
  not one per answer (#294 got two full runs, ~$2.2 each, on one commit
  five minutes apart): once a full review or re-review went over it — the
  agent's own or yours, running or ended prepared or published, by the
  ledger (`reviewedHead` in `PlanContext`, `reviewedHeads` in
  `main/agent/index.ts`; not a failed or dismissed run, nor one still
  waiting on you, whose card the next run replaces, nor a run over the
  threads only, which read none of the code; a "started" entry counts only
  while its run is still queued or working) — the author's next
  answer or request on that head is planned as a run over your threads
  only (`threadsOnly` on the job and the item). A light run planned while
  the full one still ran checks again as it starts (`fullyReviewed`: a full
  run of the head ended prepared or published) and runs full when none got
  through — the full one hit a usage limit or was stopped — logged as
  `widened` on its `run/started`. Its ledger key is the
  trigger's as before, so a full run's own trigger never comes back light.
  It runs the same skill with the skill's own `rereview: "threads-only"`
  and `statusComment: false` (`THREADS_ONLY_RULE` in the session's rules):
  your open threads checked against the head and the replies, none of the
  workflow's reviewers, no Blocker hunt on a head your review covers. The
  log says which in `run/queued` and `run/started` (`data.rereview`:
  `full` / `threads`, and the queued line's own words); the card says
  "Checking the author's answers in your threads", the chip "Checking
  threads on #N". A push is a new head, so a full re-review again; one you
  ask for is always full, while an interrupted run over the threads that
  starts over (`recoverInterrupted`) stays one. A review the agent published counts
  as yours in the plan, whatever its event (`agentReviewed` in `PlanContext`,
  from the ledger's published review and re-review keys, with the head the
  review went out on; `withAgentReview` puts its time and head in place of
  `viewerReviewedAt` / `viewerReviewedOid` while GitHub has no approval or
  change request of yours): GitHub's `viewerHasReviewed` reads
  `latestOpinionatedReviews` and never sees a plain "Comment", so every push
  to such a PR was a first review again, brief and all — six of each on one
  PR in a day. Now a new head gets a re-review of what changed, the
  base-only check compares with the agent's head, and a request that still
  stands on the very head the agent's review answered, with nothing from the
  author since, runs nothing. Only the plan reads it: the roles, `To review` /
  `Reviewed`, `isReviewDue` and `Hide my approvals` keep GitHub's answer. A
  Comment review of your own is not counted — `latestReviews` keeps one per
  reviewer, a reply in someone's thread is such a review too, and a plain
  question would shrink the whole review to a look at the latest changes. The
  agent writes no briefs: a review asked of you on a big PR starts its review
  straight away, and "Let the agent review" asks for the review itself. A
  brief was a second session over the same diff, and its questions for the
  author went into the review's prompt, so the review session checked them in
  the code itself beside its workflow — on the evening of 2026-11-25, $32 of
  briefs and $23 of that checking. A brief an older release left waiting
  closes when the PR's review is queued (`takeBrief`: its text onto the
  review's card, none of its questions into the prompt — `carry` is no longer
  read), and "Draft a review" on one no review followed starts a plain review.
  `scenarios.brief`, `runModels.brief` and the `triage` prompt stay in
  settings, unread, so an older build finds the shape it expects; Settings no
  longer shows them. The review limit (`isBigPr`) now only decides whether a
  small PR's whole workflow runs on Sonnet. A run the agent planned
  itself that fails (`fail`: a checkout the network refused, a crashed
  session) is tried once more by itself `RETRY_AFTER_MS` later (`retryAt`
  on the failed item, `dueRetry` in the plan; the new run carries
  `retryOf` and is not tried a third time) while the plan still wants that
  head — not a run you asked for, not one cut short again and again; the
  card, the toast and the PR's reason say when. A review or re-review the
  agent plans itself waits for the PR to settle first —
  authors and their own agents push every 10–30 minutes, and a day's log
  had a third of the runs review a head replaced during the run or right
  after it: `settlesUntil` in `planJobs` holds it until the PR has had no
  push, author's reply in a thread and review request (`reviewRequestedAt`,
  the latest `ReviewRequestedEvent`, of anyone — read in the hydrate) for
  Settings › Agent › Limits' `settleMinutes` (15; 0 is off). The push time
  falls back to the commit's date, so a time further ahead than the wait
  counts for nothing. The PR's reason then says until when
  (`SETTLING_WHY`) and the plan's `settling` gives the Board that time
(`AgentState.settling`): such a review's card is only "The agent reviews it
by itself in N min" (`autoStartIn`, re-rendered as its words change, not
while hidden) and "Review now", which skips the wait; a job the ledger
already has keeps the ledger's reason
  (`known`), and the plan's `wakeAt` — the first PR to settle — has the
  tick plan again then, since a quiet PR brings no new snapshot. A drive, an
  offer and a run you ask for never wait. And a review or re-review
  whose PR gets a new head while it runs is stopped at once
  (`stopMovedRuns`, on every tick, from the poller's latest read): the
  agent's own closes as superseded with `run/superseded` (what it cost, the
  head it read as `was`) and no toast; one you asked for starts over as
  asked on the new head, as after a restart (`recoverInterrupted`); a drive
  goes on — it commits on top — and so does a run going on with your
  answer. A PR's reason when it is
  idle comes from what the head's run really did (`ledgerIdle`): "Running"
  only while it is live, else how it ended, and every run's end plans
  again at once — except one taken over, cut short or ended by the
  switch-off — so no reason waits for the next poll. A drive's result
  from before the app last started is marked `needsRerun` at start: its
  push and its answer are checked against what the app took in memory
  (`pushTo`, never on disk). A drive the app's closing cut short goes on
  in its own session and worktree like a review (`recoverInterrupted`):
  its start rebuilds `pushTo` with `recoverPushTo` before the session runs
  again, so it is `recovered` and pushed only on your click; one whose
  place can't be rebuilt (`not-resumed` in the log) and one with no
  checkout recorded start over as a new run, as before.
  While its worktree is still there,
  `recoverDrives` (and a followed turn) rebuild `pushTo` from the clone's
  side — the worktree's git folder from `<commonDir>/worktrees/*/gitdir`,
  not the worktree's own `.git` file, the clone's push URL, a fingerprint
  taken now — only for the clone the app finds for the PR now
  (`trustedCheckout`, never `checkout` from state.json alone), only for a
  push URL that is the PR's repository, and refused while the
  repository's config could redirect a push or run a program for it
  (`redirectingKeys`: insteadOf, pushurl, credential/http/protocol keys,
  sshCommand, askPass, any include; a key from a file outside the
  repository counts unless the file is yours — the ones git itself names
  through `git var GIT_CONFIG_SYSTEM`/`GIT_CONFIG_GLOBAL`, Git for Windows'
  `C:\Program Files\Git\etc\gitconfig` among them, plus fixed paths like
  `~/.gitconfig` and `/etc/gitconfig`; unnamed, Git for Windows'
  `credential.helper` and `filter.lfs.*` refused every recovered drive) —
  mark it `recovered` (pushed only on
  your click) and
  read the commits again, those your session made since included. What
  still can't be read becomes `localWork` (the folder and `rev-list`'s
  count on top of the PR): the card names it, never says "nothing to
  push", and Send is refused while it holds commits. Otherwise such a
  result is stale (`staleRun`): its question or Push could only be
  refused, so it is not your move — and neither is a drive's result once
  the PR's head moved past the commit it started from (`headMoved`, by
  `drive.base` or the key's head; a head that is one of its own commits
  is excepted, whether the app or a session continued in Claude pushed
  it). GitHub then places the card (With reviewers, Merge, Open on
  GitHub…), the run is the card's note, Discard is its obvious choice, the
  chip, tray and popover don't count it as ready (`AgentState.heads` gives
  them each PR's head), and it raises no toast (`agentNoticeTitle` is null). A drive's worktree is never removed with work you
  haven't seen (`keepForWork`: a HEAD that is not the one its card
  showed, changed tracked files, or a count git couldn't make) — Discard, a
  close and the sweep keep it and its run folder, write
  `refs/prd-agent/<runId>` (create-only, a UUID run id only), and say so on
  the card; the sweep frees it, ref and all, once that work is on the PR,
  and pruning skips such a card. Run again says so once first. Reading a
  worktree never goes through its own `.git` file (no git folder from the
  clone's side: nothing is read), and `git status` — which runs the
  config's clean filters — only while git's config matches the fingerprint
  taken before the session. A drive's replies are held once when they cite a commit id the
  PR doesn't have (`shasNotOnPr`), and a PR head that moved only by the
  run's own commits (the run's head under it, it under the worktree's
  HEAD) doesn't stop them. "Open in Claude" (`continue`) — `claude
  --resume <id>` in a terminal, or, with Claude Desktop chosen,
  `claude://resume?session=<id>`, which Desktop imports by the CLI session's
  id and asks once before running (not yet checked that Desktop's turns land
  in the same transcript the card follows) —
  does not leave the card behind: a drive's or a review's card follows the
  session it resumed (`item.follow` in `state.json`, so a restart goes on
  following it) on the agent's own timer — a stat per tick, the transcript's
  tail read only once it changed and has been still for 2 s
  (`main/agent/followup.ts`). A turn that ends with a new `prd-result`
  block replaces the card's summary, questions and findings
  (`shared/agent-followup.ts`: the final message of the main conversation,
  not a subagent's, not a turn still going), and what is left is read
  again — the replies recorded through the run's wrapper, a drive's commits
  on top of the run's head (only while git's fingerprint still matches).
  A session you take over is yours: every run's rules end with `TAKEOVER_RULE` —
  the limits hold while the app runs it, and every message the app sends says it
  is the app's (`RESUME_PROMPT`, `LIMIT_RESUME_PROMPT`, `answerMessage`), so the
  first message you write yourself lets it push, reply, resolve and re-request
  review by your own rules (the guard and the credential-less git are gone in a
  resumed session anyway). The app then skips what it did: Push on a branch
  already at the drive's head pushes nothing ("Your session pushed N
  commits"), and `publishPlan` reads the thread before each queued reply (your
  reply with the same text, signed or not, is there → skipped) and resolve
  (resolved → skipped); a read that fails posts as before. A review or comment
  the session posts itself is not matched — the rule tells it to say so.
  Nothing asked and nothing left to send or push closes the card; a turn
  without the block changes nothing; a card that left Your move is no
  longer followed. A refused action's message shows
  on the open card it came from, not only at the top of the Board. The Board
  draws its cards from the saved state at once, before the first read of
  GitHub since the start: a click in that time that finds no PR waits for
  that read and is tried again (`untilFirstSnapshot`, up to
  `FIRST_SNAPSHOT_WAIT_MS`) rather than being refused as "not on the
  dashboard any more"; an action that needs no snapshot (stop, pause, an
  answer) is never held, and once a wait ran out (a first read that builds
  no snapshot, e.g. a settings error) later clicks are not held again. A
  move ready for you names itself wherever the PR shows — the Roomy line's
  button ("Send review →", "Push 2 fixes →") and the Cozy cell open its card
  on the Board, the one place it is sent from, since a bare "Open" left an
  approval waiting two days unfound — and the words every
  surface says it in: a card's line, the Cozy cell and tile, "ready for you"
  (`readyItems`) on the chip and the tray, a notification's title; the *local*
  day "Done today" and the daily run limit count on, quiet hours
  (`quietUntil`, a span that may wrap past midnight), and which regular toasts
  the agent stands in for — `agentTakesToast`: a trigger it took in On;
  `main.ts` hands it the snapshot before deciding the toasts) and
  `agent-result.ts` (what a run's final message means for its Your-move card:
  every session is told to end with a fenced `prd-result` JSON block — one
  summary sentence, the questions only you can answer, findings by severity —
  read here and held to its shapes; a message without it gets its first real
  paragraph as the summary; answering a question from the card resumes the same
  session with your answer) and
  `agent-publish.ts` (what a review prepared to post: a review session never
  posts — its skill's `publishCommand` is a wrapper of the app's that only
  records each write, checked like the skill's own `pr-review-publish.sh`, and
  the app posts the plan with `gh api` afterwards, signature added, one write
  at a time with progress on disk so a retry never posts twice; it reads the
  PR's files first (`readDiffLines`), and a review's inline comment on a line
  the diff doesn't have goes into the review's body under "Outside the diff"
  (`commentInDiff`) — GitHub refuses the whole review over one comment it
  can't place, HTTP 422 "Line could not be resolved") and
  `agent-diagrams.ts` (Mermaid diagrams of a PR's change — Settings › Agent ›
  Diagrams: after a review or a brief of a PR at least `minLines` big,
  `main/agent/diagrams.ts` runs one short `claude -p` of its own — no tools,
  `--restricted --strict-mcp-config --no-session-persistence`, in a folder of
  the app's, the PR's title, summary and diff on stdin — while the item is still
  `working`, so its slot stays taken and nothing goes out without them. The
  answer is untrusted model output posted under your name: only a plain
  flowchart or sequence diagram passes `isSafeMermaid` (no fence, no tag but
  `<br>`, no click/link/`url()`/init/`@{…}`), titles are stripped to words, one
  that looks like it carries a secret is dropped whole. A flowchart can't be
  parsed without a DOM, so main asks the renderer (`agent-check-diagrams` →
  `agent:diagramsChecked`, one boolean per source back, never text) and posts
  none unchecked. A review's diagrams are its plan's last write, a `note` step
  (an issue comment, signed) that only the app adds — the capture script has no
  such write — and none is drawn or posted while the PR's conversation already
  has a Mermaid comment, whoever drew it (the creatio-pr-watch reviewer draws
  the same kind, with the same three colours). The card renders them with the
  renderer's own mermaid, loaded on first use, labels as SVG text and the SVG
  sanitized again to SVG only — HTML in a `<foreignObject>` came out empty) and
  `agent-reapprove.ts` (approvals a base-only push dismissed — a branch rule
  that dismisses approvals on every push takes them away when the base is
  merged in, though nothing of the PR changed. Two offers with a button, like
  a merge offer, never a session: `reapprove` gives your approval again on
  someone's PR, `reask` asks your PR's reviewers again. The policy points at a
  PR from its state alone — someone's PR you reviewed with no approval or
  change request of yours standing, or your PR with no approval left — and
  holds someone's PR (no review of its head starts) until main has read it:
  once per head (`ReapproveMark`s in `state.json`, by ledger key),
  `main/agent/reapprove.ts` reads the PR's timeline — a reviewer's latest
  review DISMISSED and the `ReviewDismissedEvent` of that very review, matched
  by review id (author and commit can match an earlier dismissed approval),
  saying it was APPROVED, so a dismissed change request never becomes an
  approval and any later word of theirs wins — and then checks the push in
  your clone (`baseOnlyPush`; no clone, no offer): everything between the
  approved head and the new one must be merges of the base on the branch's
  first-parent walk (`baseMerges` over `rev-list --parents old..new --not
  <base>`), and each merge's tree exactly what `git merge-tree --write-tree`
  makes of its two parents — so an own commit, a rewrite, a conflict resolved
  by hand or a merge carrying changes of its own all pass. Diffs were compared
  first and dropped: a change moved to a spot with the same context, or a
  `--- `/`+++ ` content line read as a header, slipped through. The git calls
  run under `withNoHooks` + `safeGit` and leave the clone as it was — the
  fetch takes `--no-write-fetch-head --refmap=`, so not even a remote-tracking
  branch moves (a test pins both on a real repository).
  Shadow offers it, On gives it at once; the PR is read again before anything
  goes out, the approval carries one line and the signature, and turning an
  offer down hands the head back to the other rules — a read that failed is
  tried again ten minutes later, never by the plan it ends in, which would
  start it over at once) and
  `agent-stack.ts` (the agent and GitHub's native stacks: each layer's diff is
  its own, the stack merges only with a linear history, and GitHub rebases
  the layers above after a lower one merges — so a session on a layer is
  told its place (`stackRules`: a review keeps to its layer, a finding in a
  lower layer's code is a note, not a comment here; a drive never merges the
  base in), a layer of yours that conflicts gets no drive but a "Rebase
  stack" card (the agent never rebases or force-pushes — the button on
  GitHub, or `gh stack rebase` + `gh stack push`), only the lowest broken
  layer of your stack is driven (`brokenLayerBelow`; the ones above wait),
  a drive's commits with a merge in them are neither kept at the run's end
  nor pushed (`collectDrive` counts merges), and a push to a layer with open
  layers above says they need Rebase stack. Not stack-only: a PR you
  reviewed that got a push and nothing else since — no reply, not asked
  again — is held while main checks in your clone that the new head is the
  change you reviewed on a new base (`checkBaseOnly` / `sameChangeOnNewBase`
  in `main/agent/reapprove.ts`: "the change you reviewed" is the reviewed
  head against the base it had then, put onto the base commit the new head
  sits on with `git merge-tree --merge-base`, and the result must be the new
  head's tree exactly — a stack GitHub rebased, a Rebase stack, the base
  merged in). The base it had then matters — a layer retargeted onto the
  trunk without the layer below merged carries that layer's code in its
  diff now — and it is taken from GitHub's own records only, never from a
  branch tip, which whoever pushes to it chooses: one read of the PR's
  timeline since your review; nothing there means the same branch, moved
  forward; one `BaseRefForcePushedEvent` (a lower layer GitHub rebased)
  means the tip it records from before; one `BaseRefChangedEvent` (moved
  onto the trunk when the layer below merged) means that lower PR's head as
  GitHub kept it at the merge — the only PR of this very repository, never a
  fork's, merged from the old branch into the new base after your review.
  Anything else — two changes, a second page, no such single PR — is
  "changed": the check fails closed. Then no re-review runs; once per head
  and base (`baseOnly` marks in `state.json`, keyed
  `…|rereview|<head>|base`, holding the base they were for), with commits the
  clone lacks fetched by id; no clone or another review of yours since makes
  it "changed" or looks again, and a failed check waits ten minutes like
  re-approve's. The merge itself is not adapted yet: GitHub's
  synchronous merge API, which `gh pr merge` uses, does not support stacked
  PRs — the asynchronous `merge-async` endpoint does).
  The header's weather icon has its own: `weather.ts` (WMO weather code →
  one of seven kinds, and parsing Open-Meteo's geocoding and forecast answers;
  `main/weather.ts` fetches them for the city in Settings or, with no city,
  for the location saved by Settings' "Use my location" — the only things
  that leave the machine, so with neither nothing is sent and the header
  shows no weather at all (`WeatherBadge.tsx`: one static icon and the
  temperature beside the PR count) — and caches the answer 30 min, a failure
  5, keeping the last good answer through a failed refresh; the `weather:get`
  channel takes no argument, so the renderer cannot point the request
  elsewhere). Nothing asks for the location on its own: only that button
  does, over `weather:locate` (no argument — the coordinates come from the
  OS through main, never from the renderer), and they are kept rounded to
  ~1 km in `userData/weather-location.json` (`main/weather-location.ts`). Not
  `navigator.geolocation`: in Electron it calls Google's paid geolocation
  service and, with no API key, times out without a prompt.
  `main/locate.ts` asks the OS instead — on macOS the `prd-locate.app` helper
  (`native/macos-locate`, Swift/Core Location, built universal by
  `scripts/build-locate.mjs` into `dist/native` and shipped through
  `extraResources`), run with `open -n -g -W --stdout`, because Location
  Services prompts only for a bundle with a usage string and a bare child
  binary stays "not determined"; the hardened runtime needs
  `com.apple.security.personal-information.location`. On Windows it is
  GeoCoordinateWatcher in Windows PowerShell. Keep any such
  module Node-free — a `node:` import there breaks the renderer build (Vite fails
  to bundle it). A guard test in `tests/run-tests.cjs` asserts the compiled
  `notify.js`, `pr-filter.js`, `issue-key.js`, `hotkeys.js`, `pr-group.js`, `task-prs.js`,
  `pr-table.js`, `view-mode.js`, `claude-launch.js`, `claude-sessions.js`,
  `settings-search.js`, `host-status.js`, `jira-status.js`, `stale.js`, `agent-defaults.js`, `agent-publish.js`,
  `agent-stream.js`, `agent-result.js`, `agent-view.js`, `agent-diagrams.js`,
  `agent-reapprove.js`, `agent-stack.js`, `agent-explain.js`, `approval-feedback.js`, `weather.js`, `ui-style.js`, `refresh-show.js`, `list-nav.js` and `upsource.js` stay free of `node:` builtin references, so the
  invariant can't regress unnoticed; extend that list before value-importing
  another `shared` module.
- **renderer** (`src/renderer`, Vite + React + Tailwind v4) — the dashboard UI.
  It talks to main **exclusively** through `window.api` (the preload bridge):
  no direct network, no Node access (`contextIsolation` on, `nodeIntegration`
  off). The list renders in one of four display variants, chosen by the
  Finder-style `ViewSwitch` in the header row next to Refresh and persisted with
  the other view preferences in `localStorage`: `roomy` (`PrCard`, the original
  full cards and the default), `cozy` (`PrTable`), `compact` (`PrTile`) and
  `board` (`PrBoard`: what needs you first, then what doesn't — a sentence of
  how much is yours, and under it every run that works right now with its
  plan's progress and Watch (`LiveRuns`; a click on its title scrolls to its
  row): with five tall Your-turn cards above it, "The agent is on it" sat a
  screen down and a working agent looked idle. In two columns that section is
  already at the top beside Your turn, so the list is left out there and Watch
  sits on the section's own rows; Your turn, every decision as an open card, readiest
  first (a merge or an approval in one click, then a question or a brief, a
  failure, then a review nobody started), each saying what happened, what to
  read (the summary, findings, what goes out on GitHub, the commits, the
  pushed-back comments; a drive's commits are its branch's first-parent line
  and its diff is each of them in turn, a merge shown against git's own merge
  of its parents (`withoutBaseChanges` in `main/agent/drive.ts`; a git older than 2.36 has no remerge and shows the whole range), so a run
  that merged the base in shows its own work and the conflicts it resolved,
  not every commit of the base — one card listed 43 of master's commits), your move with what its button does, and what comes
  next; then rows that ask nothing of you — the agent is on it, waiting on
  others, done today — each with what comes next and what you could do one
  click away. Where a PR stands is still `boardStage` in
  `shared/agent-view.ts`, one pure function the chip and the tray read too,
  so a PR shows once; the words are `shared/agent-explain.ts`. A card nobody
  started (asked of you, red CI) offers "Let the agent …" first and GitHub
  second, never only a link — but never a button main would refuse: your PR
  from a fork (the agent never pushes to one) says how to fix it yourself, and
  a PR your own Claude session holds offers "Open your Claude session" first
  (`control: "session"`; the Board finds the session the way the card's Claude
  button does and switches to it). A review asked of you whose agent run on
  this very head ended with nothing to post and nothing that holds an approval
  back (`approvableReview` in `shared/agent-view.ts`: its own `prd-result`
  block, no Blocker, no Major, no question for the author) offers "Approve"
  first (`approve`, only the run id over IPC) and ranks with the other
  one-click moves. The run is the head's latest review whatever day it ended
  (`approvableRun`): the card otherwise reads today's runs only, so a review
  that ended yesterday on the same head left "Let the agent re-review" and no
  Approve; a later review of the head that posted, was cut short or that you
  discarded means none (one closed before it ever ran doesn't count). Later
  is by `startedAt`, since a Discard or an Approve stamps `finishedAt` again.
  Main checks the rule again,
  reads the PR again — open, same head, your approval not already on it — and
  posts an APPROVE of that head with one line and the signature, logged as
  `run/approved`; the run is then marked published, so it is offered once.
  Your PR whose change requests are all answered (`answeredChangeRequests` in
  `shared/github.ts`: no thread waits for you, and each such review has a new
  head or a reply of yours since) but whose reviewers nobody asked again offers
  "Ask for review again" (`askReview`, only the PR id over IPC: main reads the
  PR again and requests the review, logged as `run/review-asked`) — GitHub
  keeps "Changes requested" there, and "Let the agent fix it" only found
  nothing to fix, run after run (github-pr-manager#134). "Push & reply" makes
  that request by itself once its replies are out (`askAfterPush`, by the same
  rule on a fresh read, only to reviewers in whose threads it answered; best
  effort, the button stays for the rest). The plan starts no comments drive on
  such a PR (`plannedDriveReasons`); a run you ask for still may. Red CI, a conflict or
  a bot's change request keeps the fix card.
  Your PR approved with feedback in the approval's text
  (`hasUnaddressedReviewFeedback`, which keeps `canBeMerged` false until you
  put 👀 on that review) is Your turn, never "With reviewers": "Approved with
  feedback" lists each approval's points and offers "Mark as read 👀"
  (`markFeedbackRead`, only the PR id over IPC: main reads the PR again and
  puts EYES only on what the card showed — the snapshot's `reviewFeedback`,
  by review id and `updatedAt`, the time of its text: `lastEditedAt`, else
  `submittedAt`, never GitHub's own `updatedAt` of the review, which moves
  without an edit; a review new or edited since refuses the
  whole click and the Board reads the PR again, since the 👀 says "I read
  this"; your 👀 from before a review's last edit is taken off first
  (`ackBeforeEdit`), as GitHub doesn't give a reaction twice; logged as
  `run/feedback-read`), "Let the agent address it" (`enqueue` with
  `feedback: true` — the only ask that adds the `feedback` reason,
  `askedDriveReasons`; Run again and a recovered run keep it only if they had
  it, and the plan never starts one by itself; always Shadow, since an
  approval's text is anyone's words; its own prompt, and rules that name only
  the approvals the card showed at the ask — kept on the item as
  `feedbackShown` and read back through `feedbackToRead`, so one that came
  or changed after the click is not its work; a run that changed nothing is
  the card's answer, not a failure — `isFeedbackOnly` / `answersReviewers`
  in `shared/agent-view.ts` say which runs those are) and the review on
  GitHub. A drive on reviewers' comments alone (`isCommentsOnly`) that ends
  with no commits, nothing to send, its own `prd-result` read in full, no
  question and no Blocker or Major found them all addressed: like a clean
  self-review (`nothingToFix`, which covers both) it goes to Done and the PR
  waits for its reviewers — never "couldn't finish" in Your turn
  (creatio-ai-app-development-toolkit#332). Which text is feedback is `shared/approval-feedback.ts`
  (`readApproval`, Node-free): a plain yes, the app's own approvals (one of
  `APP_APPROVAL_LINES` first — the same source main posts them from — and
  nothing after it longer than a signature) and a creatio-code-review
  approval with a positive sign that it had no finding — no list item at all,
  folded or not, and a sign of no finding — are clean. Since
  creatio-development 1.7.254 that sign is the review's own `strictverdict` in
  its meta line (read as a whole comment at a line's start, pairs split in
  code): `approve` is clean (its listed points are Minors, `minorOnly`), any
  other verdict is feedback, and no regex reads the words. A review from an
  older plugin has none, so its words still decide: `mode=lenient` in the
  meta line or its own "approve (no findings)". Every other text is feedback, a folded `<details>`
  included, and every list item of a creatio-code-review approval is a point
  (`note` when it names no severity), since nothing makes its publisher name
  one. Hidden comments are stripped in one indexOf pass and a body is read to
  GitHub's 65,536-character cap. `reviewFeedback` is in the poller's snapshot
  hash, so the card follows an edit. An approved PR of yours that still waits
  names what holds it (`approvedHold`) instead of "Waiting for reviewers", in
  the one order the agent's idle reason (`mergeBlocker`) names it too —
  `MERGE_HOLDS` in `shared/agent-view.ts`: CI running, a reviewer or team,
  the feedback (never on that card: such a PR is Your turn), a required
  review, behind base, open threads (the card only; for the agent the
  threads setting decides), or GitHub not calling it mergeable yet.
  A prepared review whose PR got a new head since (`reviewMoved`: the plan's
  `commitId`, else the key's head) offers "Re-check" (`recheck`, a `retry` on
  the head now) in place of Approve / Send, which main would refuse; it is not
  "ready for you" and raises no toast. A refused Send makes the Board read
  GitHub again, so a head the poll hadn't seen turns the button too.
  Every Your-turn card has "Not now" (`notNow`,
  only the PR id goes over IPC): main stores the card's `cardKey` — the PR's
  head, `updatedAt`, CI and conflict state, and its latest run — in
  `state.json` (`setAside`), and while that still reads the same the card
  sits folded under "Set aside" and out of every "ready for you" count
  (`readyItems`, `hiddenReady`). Main sets aside only a card in Your turn,
  and one rule (`stillAside`) says a card is still aside: its PR on the
  dashboard, the same key, the card still in Your turn. Anything new on the
  PR ends it — `getState` filters at once, and every snapshot prunes and
  tells the window, the agent on or off — or Bring back (`bringBack`) now. The two lanes are a tag on each card, not rows
  of columns: a move was missed for days among eight equal columns. The
  three variants it was picked from are on the `prototype/board-redesign`
  branch. Like Cozy it turns off Group-by and Sort).
  Roomy and Compact are the same grid at two densities — one `PrList` renders
  both, so their column counts are the only difference and can't drift. Cozy is
  the odd one out and deliberately so: it is one FLAT table sorted by any
  column, because a table per group would sort inside its group only and could
  not answer "the oldest PR of all of them"; while it is on, `App.tsx` skips the
  grouping pass and both the Group-by and Sort dropdowns are disabled rather
  than hidden, so it is visible which control took over. Its rows sort through
  `shared/pr-table.ts`, where each column also declares a `minWidthRem`;
  `TABLE_MIN_WIDTH_REM` sums them and goes on the table as a `min-width`,
  because a fixed-layout table ignores a `min-width` set on the cells — that one
  number is what keeps a narrow window from squeezing the title column down to
  one letter. Every column is resizable (a grip on its header edge, drag or
  arrow keys, double-click to reset; the dragged widths persist in rem as one
  `tableColumnWidths` map with the other view prefs, and cells clip with
  `overflow-hidden` so a narrowed column can't paint over its neighbour). The row's icon buttons
  (mark as seen, copy, ignore, close) float beside the Actions cell on hover or
  selection, so they take no width from the titles. The
  Pull-request column is the elastic one: until it is dragged it carries no
  width and absorbs the window's slack, and once dragged a trailing auto-width filler
  column takes the slack instead — a declared width on every column would
  otherwise have the browser spread the leftovers proportionally and silently
  widen the column just set to an exact size. The table scrolls inside a box
  whose height is *measured* down to the bottom of the window (`useScrollerHeight`)
  rather than a `calc(100vh - Xrem)`: the filter row above it wraps to a second
  line on exactly the narrow windows where the horizontal scrollbar matters. The
  box is what makes that scrollbar visible at all — a scrollbar sits at its own
  element's bottom edge, so while the page did the scrolling it lived below the
  fold and a table clipped on the right looked complete. Two traps that measuring
  walked into: the floor on that height must stay small (a floor taller than the
  space actually left pushes the box's bottom, scrollbar included, back below the
  window), and it re-measures in a `useLayoutEffect` after every commit rather
  than through a `ResizeObserver` on the page — the page's height includes the
  box, so the observer saw its own effect, Chromium dropped notifications, and
  the box kept a stale height across a window resize. `.table-scroll` in
  `styles.css` styles the bar for the same reason: macOS's overlay scrollbars
  fade out seconds after the last scroll.
  In Compact, the tile's one glyph row is where the signals the card spells out
  in pills live (role letter, review tally, back-to-you / stacked / new-comments
  / conflict markers, thread count, CI) — each with its own `title`, since a
  glyph row is only readable once you can ask what a glyph means. The tile title
  is clamped with `line-clamp-2` and must NOT also
  carry `block` — the clamp works by `display: -webkit-box`, so a `block` next
  to it wins on stylesheet order and the titles run to any number of lines,
  which is what made the tiles in a row different heights.

## Repository skills (Claude and Codex)

Keep repository skills in `.claude/skills/<name>/SKILL.md`. The tracked relative
symlink `.agents/skills` → `../.claude/skills` exposes that same directory to
Codex's repository skill discovery, including newly added skills. Edit the
canonical Claude directory; do not copy skills or replace the symlink with a
separate directory. Skill resources and scripts stay beside their `SKILL.md`.

## Build / run

- `npm run dev` — Vite dev server (HMR) + Electron pointed at it. The main
  process compiles in `tsc --watch` and Electron restarts after each clean
  build: it reads `dist/main` only at startup, so a one-off compile kept a dev
  app on stale main code while the renderer hot-reloaded and looked current.
- **A build that isn't the installed app has its own data folder**,
  `<userData> (dev)` (`main/dev-user-data.ts`, set at the top of `main.ts`
  before the single-instance lock): one run from source (`!app.isPackaged`) or
  from a packaging folder — on Windows a packaged exe with no
  `Uninstall PR Dashboard.exe` next to it is a `dist/win-unpacked` build
  (`isInstalledBuild`). All of them are named "PR Dashboard", so every
  worktree's build used to read and write the installed app's `settings.json`
  and agent state: a branch with a reshaped setting saved it in its shape, and
  the release the next auto-update restarted read it as defaults — "settings
  reset on every update". Such a build also leaves the launch-at-login entry
  alone (Windows writes it with the running exe's path, so the next sign-in
  started a worktree's old build) and takes no updates (`win-unpacked` ships
  `app-update.yml`, and its update would run the real installer). The first
  launch copies `settings.json` (agent switched **off**), seen, ignored,
  window and weather-location state from the installed app, once — never the
  Jira token, whose key on Windows lives in the folder's own Chromium state.
  It no longer shares the installed app's single-instance lock, so both can
  run at once: two pollers, two sets of toasts, and two agents on the same PRs
  if you switch its agent on. Delete the `(dev)` folder's `settings.json` to
  seed it again. macOS has no such check: a `dist/mac*` app counts as
  installed.
- `npm run build` — `tsc` (main) + `vite` (renderer) → `dist/`.
- `npm run typecheck` and `npm test` — the gate before any push.
- `npm run package` / `npm run package:dir` — electron-builder (dmg / nsis).
- `package:dir` goes through `scripts/package-dir.mjs`: on macOS with no
  Developer ID in the keychain it signs with an "Apple Development" identity
  of the release team (`RELEASE_TEAM_ID`) instead of electron-builder's
  fallback, the first non-Apple certificate. A signature with no Team ID is
  kept in the "PR Dashboard Safe Storage" item's partition list by its
  cdhash, which every build changes, so each local build asked for the login
  keychain password again; `teamid:` is the partition the release already
  holds. Any `CSC_*` variable leaves the choice to electron-builder.
- `npm run release:mac` — signed + notarized macOS DMG/ZIP (needs Developer ID).

## Conventions

- **Review readiness** is an on-demand GitHub read (`pr:reviewReadiness`,
  `shared/review-readiness.ts`). It verifies the dashboard head, reads checks
  and commit statuses by SHA, and matches Copilot reviews by `commit_id`.
  Keep this evidence outside merge and review-publication policy.
- Two tsconfigs: `tsconfig.main.json` (CommonJS, `rootDir: src`) and
  `tsconfig.renderer.json` (ESNext). The packaged entry is
  `dist/main/main/main.js` — keep `rootDir: src` so that path stays stable.
- New IPC channel: add the handler in `main.ts`, expose it in `preload.ts`, and
  type it on `PrManagerApi` in `shared/types.ts` (the single source of truth for
  the bridge). Validate any renderer-supplied argument in `ipc-validation.ts`.
- Keyboard shortcuts live in the application menu (`menu.ts`), not in renderer
  key handlers: a menu accelerator fires whatever has focus and it shows the
  user what the shortcut is. Both items forward to the renderer over IPC
  (`menu:open-settings`, `menu:refresh`, `menu:find`) because the renderer owns
  the view and the loading state. View › Search (CmdOrCtrl+F) focuses and selects
  the search box of the screen on view — the PR list's or Settings', each marked
  `data-find-field`. Both actions surface the window first (`createMenuActions`,
  unit-tested): close-to-tray makes hidden-but-alive the normal idle state, and
  on macOS the app can be frontmost with no window on screen, so a shortcut that
  only pushed an event would look dead while still spending a GraphQL request. `CmdOrCtrl` covers both platforms — Cmd+, / Cmd+R on macOS,
  Ctrl+, / Ctrl+R elsewhere. Two traps the template exists to avoid:
  `setApplicationMenu` **replaces** Electron's default menu, so the role-based
  menus have to be re-declared or Cmd+C/V/A in the search and Jira-token fields
  disappear; and the macOS `windowMenu` role omits Close, so `{ role: "close" }`
  is spelled out or Cmd+W (the close-to-tray gesture) silently stops working.
  The `reload` role must stay out — it would claim CmdOrCtrl+R and shadow
  Refresh. F5 is the second Refresh shortcut and is handled by a renderer
  `keydown` listener, because one menu item carries exactly one accelerator and
  a hidden duplicate item's accelerator is not reliable across platforms. Its
  decision lives in `shared/hotkeys.ts` (`shouldRefreshOnKey`, another Node-free
  value-import carve-out) so it is unit-tested without a DOM — and it excludes
  OS key auto-repeat, or holding F5 chains forced polls: the renderer's
  in-flight guard drops only the presses that land *during* a poll. That guard
  alone does not cover a burst of *distinct* presses (a fast double-tap, or
  CmdOrCtrl+R held — the menu carries no `repeat` flag to filter on), so
  `App.tsx`'s `refresh()` — shared by the header button, CmdOrCtrl+R and F5 —
  additionally gates on `shouldAllowForcedRefresh`, a short shared cooldown
  timestamp also in `hotkeys.ts`. Both shortcuts are suppressed while the
  Settings screen is open: a refresh there would spend a GraphQL request behind
  a screen that shows none of it, and switching the view out from under an
  in-progress edit (a half-typed Jira token) was rejected instead.
- **The display variants are CmdOrCtrl+1…4**, radio items in View in the
  order of `VIEW_MODES` (`menu:view-mode`). The renderer owns the mode, and
  Electron ticks a radio item on its own click, so every change is reported
  back (`view-mode:report` → `markViewMode`), and a press the Settings screen
  ignores is answered with the mode still on view.
- **Walking the list from the keyboard** (Roomy, Cozy, Compact; not the
  Board): `shared/list-nav.ts` decides the keys, `renderer/src/pr-nav.ts` moves.
  J / K start and go on in list order, the arrows follow the grid once a PR is
  selected (before that they scroll the page), Enter opens, C copies the link,
  I ignores and goes on to the neighbour, Esc leaves; Enter or ↓ in the search
  box goes to the first PR found and Esc there clears it. The selected PR is
  the focused one (`navProps` on every card, tile and row: a new one needs
  it), so a move re-renders nothing. Letters are read by the key's place when
  the layout is not Latin: on a Ukrainian layout J types "о".
- **An ignore shows a toast with Undo** (`ActionToast`), since the PR leaves the
  list at once. An empty list offers only buttons that bring rows back
  (`emptyStateActions`). Folded groups persist with the view preferences
  (`parseFoldedGroups`), never pruned against the groups on screen.
- **The Dock badge** (`main/dock-badge.ts`, macOS) is the Board's Your turn with
  no filter on (`yourTurnCount`). It is updated before the window-visibility
  gates, since a hidden window is when it is all you see, and macOS shows it
  only while the app may badge its icon (System Settings › Notifications).
- Settings never contain tokens; tokens are resolved per host via `gh` at fetch
  time (`config.ts`).
- **A save never erases a field another build wrote.** Loading reads a field
  this build doesn't know as nothing, so `persistSettings` merges the file on
  disk back in (`keepUnknownSettings` in `shared/config.ts`): every field
  outside this build's known shape — the defaults plus the optional fields in
  `OPTIONAL_SETTINGS_SHAPE` — is kept at any depth, while a known one always
  comes from the save, so a cleared Jira site, Upsource address or removed
  repo path stays gone (an empty object in the shape, like `claude.repoPaths`,
  is a map owned whole; arrays too). A known field whose value this build
  rejects is not kept: validation turns it into the default, and the save
  writes that default (a newer build's `uiStyle` is lost to an older one's
  theme toggle). `OPTIONAL_SETTINGS_SHAPE` is typed against `Settings`, so a
  new optional top-level field, or a new key of `jira`/`upsource`, fails the
  build until it is listed — unlisted, clearing it in Settings would bring it
  back from disk. Renaming or reshaping a field therefore needs both
  directions: read the old key, and expect an older build to keep writing it.
  A field removed on purpose — a moved secret — goes in
  `RETIRED_SETTINGS_FIELDS`, or the merge keeps it alive.
- **Only a missing `settings.json` is the first run.** `readSettingsText`
  (`main/settings.ts`) returns empty settings for ENOENT alone; a read that
  fails otherwise is tried again a few times (EBUSY/EPERM/EACCES/EAGAIN — a
  scan or an installer holding it), then throws `ConfigError`, which the
  poller and the UI show as an error. The retries sleep on the main thread and
  `loadSettings` runs on every poll tick, so a transient error that outlasted
  them is remembered for a few seconds (`READ_FAILURE_MEMO_MS`): calls in that
  time throw at once, with no retry (a Save's read-before-write reads anyway),
  and each failure is logged once until a read succeeds. A start that cannot
  read them runs on the defaults but leaves the OS login item as it is. It
  used to read as "no
  file", so a file that was there but unreadable looked like a first run, and
  the next save wrote defaults over it. So `persistSettings` refuses to write
  over a file it could not read, writes through a temporary file renamed over
  the old one — the rename retried like a read, since a scanner opens the file
  it just saw written; one that still fails removes the temporary file and
  throws `ConfigError`, the old settings intact — and `App.tsx` reads the
  config again once a snapshot polled hosts the config doesn't list
  (`configLooksStale` in `shared/host-status.ts`; it was read once on mount
  and never again). `userData/main.log`
  (`main/diag-log.ts`, capped, `.old` kept) records each start — version,
  argv, data folder, how many hosts and whether the agent loaded — every
  failed settings read and the updater's downloads and errors (one line each;
  an error's stack is in `userData/updater.log`): read it first when settings
  "reset" again.
- **A packaged app's copy of the data folder** (Windows, `main/data-copy.ts`).
  A process started from an MSIX app keeps that app's view of `%APPDATA%`.
  Claude Desktop's terminal and sessions are such processes: their writes land
  in `%LOCALAPPDATA%\Packages\Claude_<id>\LocalCache\Roaming\PR Dashboard`,
  and their reads show that copy over the real folder.
  `GetCurrentPackageFullName` still says "not packaged", so nothing in the
  process tells it apart.
  - **The story behind "settings reset after every update".** The settings
    one user had saved since a start from Claude lived in Claude's copy. The
    app started from the Start menu, the desktop, the login entry or an
    update's relaunch (`ExecShellAsUser`, through Explorer) read the real,
    nearly empty folder. The same exe and file read fine from the shell,
    because the shell itself sits inside Claude's view.
  - **What the app does.** At start, `findDataCopies` looks for
    `Packages\*\LocalCache\Roaming\<userData's name>` holding a
    `settings.json`. It logs each copy to `main.log` and calls a copy
    `inside` when the data folder's `settings.json` opens the same file, or
    `outside` when it opens another one. The banner (`DataCopyBanner`, over
    `app:dataCopy`) says why settings look reset: inside, start the app from
    the Start menu; outside, the copy holds what was saved there.
    `app:showDataCopy` opens only the folder main found and takes no
    argument. In the plain-browser mock, `?dataCopy=inside|outside` previews
    the banner.
  - **How to see the real folder from a Claude session.** Run the command
    through `explorer.exe <script>.cmd`. A test of the installed app with the
    real profile must not start it from a session.
- Jira is read through the Atlassian `twg` CLI first, the API token second —
  the `gh` model again: twg signs in with OAuth and refreshes itself, so there
  is nothing to expire. `shared/jira-pass.ts` picks the source per pass (twg
  not installed → token silently; twg signed out → token, reported only when
  the token can't run) and is unit-tested with an injected twg runner. A twg
  that hung or failed is skipped for a number of *passes*, not seconds: the
  next tick starts a full poll interval after this one ends, so any time
  window shorter than that interval has always expired by then.
  `main/twg.ts` owns the processes, `shared/jira-twg.ts` the arguments, output
  parsing and failure classes. The sign-in terminal opens through
  `openTerminalWith` in `main/terminal.ts`, the one terminal launcher.
  `jira:status` never waits on `twg whoami` (it can take many seconds while
  twg renews its session): it answers with the last known twg status, or
  `checking` before the first, and one shared `whoami` refreshes it
  (`createTwgStatusCache`). A twg that fails on the subtask parents backs off
  as well, since the issues themselves then come from the cache. Every twg run passes `--mode user --output json
  --output-summary none`, or an inherited `TWG_AGENT_DEFAULTS` swaps the JSON
  for a YAML envelope. Tests must inject a runner (`buildJiraEnricher(…, {
  runTwg })`): the default spawns the machine's real twg. The issue caches are
  per source, so one source's "not found" never hides a key from the other.
- A rejected API token is NOT a 401 on the site URL: Jira serves it
  anonymously as `200 {"issues":[]}` and says so only in
  `X-Seraph-LoginReason: AUTHENTICATED_FAILED`. `fetchTokenChunk` checks that
  header (failure values only) on every response, pinned base included, and
  throws `JiraAuthError` before anything is cached — only on a trusted answer
  (`resultIsTrustworthy`): a scoped token that reached the site alone because
  the gateway was skipped is refused there too, so that is a plain error,
  retried next pass — counted as a trusted
  answer, the anonymous 200 would pin the site base, write a negative entry per
  key and show as "no parent tasks resolved". The `auth` health drives a banner in every grouping, one OS
  notification on the transition into it, and the pass stops sending that
  credential until the token, the account email or the site changes. The
  Settings header names the source that can sign in now (`signInSource`: twg
  signed in, or a token with its email), never `configured`, which stays true for a
  signed-out twg so the saved grouping survives. Atlassian has no API that creates a user's API
  token, so the banner can only link to id.atlassian.com (or start
  `twg login --force` in a terminal).
- Window size/position persist in `userData/window-state.json`
  (`main/window-state.ts`), **not** in `settings.json`: `loadSettings()` throws
  `ConfigError` on an unexpected shape and the poller surfaces that, so a stray
  geometry value must never be able to make the app look unconfigured. The
  geometry rules are pure in `shared/window-bounds.ts` — the display list is a
  parameter, since `screen.getAllDisplays()` is only valid after
  `app.whenReady()` and passing it in is what makes the off-screen cases
  unit-testable. Saved bounds are dropped (back to the centered default) when no
  display they still intersect exists, so a window from a disconnected monitor
  cannot come back unreachable. `getNormalBounds()` plus separate
  `isMaximized`/`isFullScreen` flags — `getBounds()` on a maximized window would
  persist screen-sized bounds as the "normal" size. Writes are debounced on
  move/resize and **flushed on `close` before `trayController.handleClose`**:
  close-to-tray may hide the window, and a hidden window's bounds are not
  reliable.
- **On macOS and Windows the page's header is the window's title bar**
  (`main/title-bar.ts`: `titleBarStyle: "hidden"`; Linux keeps the system
  frame). The room for the window's buttons — the traffic lights on the left,
  Windows' own on the right — is `env(titlebar-area-*)`, which
  `titleBarOverlay` provides: right at any page zoom, absent in full screen,
  so no IPC carries it. Windows' buttons have no fill, so each look's header
  shows through, and their glyphs are set again on every theme change.
  `.titlebar` in `styles.css` is the drag region, on only while
  `<html data-titlebar>` (`left` / `right`, the buttons' side) is set
  (`renderer/src/title-bar.ts`). A drag region takes clicks and hovers
  whatever is drawn over it, so controls in the header and everything
  portalled to `<body>` are `no-drag`; a popover rendered inside `#root` over
  the header needs the same. A new screen without the header needs its own
  `.titlebar` strip, like Settings. A frameless window has no menu bar on
  Windows, so main opens the application menu on a press of Alt alone
  (`createAltTap`). The browser mock shows none of this.
- Launch at login starts the app **in the tray** when close-to-tray is on —
  **on macOS only** (`startsInTray` in `main/login-launch.ts`; macOS relies on
  `wasOpenedAtLogin`, best-effort — login items there take no arguments). On
  Windows the window opens at sign-in: Windows 11 puts a new tray icon behind
  `^`, so a tray start looked like the app had not started, and the Run-key
  entry is now the plain exe (an older build's `--hidden` entry is rewritten
  on the next start and ignored until then). A tray start creates the first
  window with `show: false`, and it is
  shown anyway if the tray icon failed to appear, since a hidden window with no
  icon is unreachable. The saved maximized/full-screen state waits for the
  first `show`, because `maximize()` would itself show the hidden window.
  The Run-key value is named after the AppUserModelID, so a build that ran
  before `setAppUserModelId` left an `electron.app.PR Dashboard` value behind
  and the app started twice at sign-in, once without `--hidden`;
  `staleLoginItemsFor` deletes it on every apply, whatever the preference is.
- **An update installs silently and starts the app again**
  (`quitAndInstall(true, true)` in `main/updater.ts`, 3 s after the download).
  The Windows installer is the assisted one (`oneClick: false`), and its NSIS
  templates start the app after an update only when silent (`isForceRun` *and*
  `Silent` in `installSection.nsh`); a plain `quitAndInstall()` quit the app
  and left the wizard waiting for clicks — an update downloaded at night kept
  the app closed until morning, its Finish page the only way back. Silent, the
  installer takes the install mode and folder from the previous install's
  registry entry (`initMultiUser` in `assistedInstaller.nsh`) and starts the
  app through the Start menu shortcut, with its window shown.
- `PRD_DEBUG=1` enables main-process diagnostics; `PRD_SMOKE_EXIT_MS=<ms>` makes
  `electron .` self-quit after the renderer loads (a non-interactive boot check).
- **When each host was really read** is `userData/poll.log` (`pollDiag`, capped
  like `main.log`): one line per fetch — PR count, changed or `unchanged ×N`,
  cost and budget left, the backoff and the spacing to the next fetch. Read it
  first when the dashboard "shows a stale PR". The no-change backoff is per
  host (`HostSlot.unchangedStreak`) and stops at ×2 while the host has a hot
  PR (`HOT_BACKOFF_MAX_FACTOR`): CI, pushes and your own activity raise no
  notification for you, so on your own PRs the poll is the only signal; the
  loop also wakes for each host's notifications probe (`computeNextWakeMs`),
  not only when a host is due, and counts only pull-request notifications (an
  issue in a tracked repository would force a fetch every minute for nothing).
  A wake or refresh clears every host's backoff, but never a budget hold.
- **The PR agent's log** is `userData/agent/log.jsonl` — one JSON line per
  event, kept for Settings › Agent › Policy's retention (its "Show the log"
  opens the folder). Read it first when the agent did something odd. Every line
  has `at`, `kind`, `event`; most have `prId`/`prNumber`/`repo`/`runId`, a
  change has `from`/`to` and `ms` (how long the `from` side lasted), the rest is
  in `data`. Kinds: `run` (a run's own steps — `queued` with mode, reasons and
  PR size; `started` with its folder, the model and effort it was started
  with (`reviewerModel` when its reviewers went to Sonnet) and queue wait; its end,
  `needsYou`/`done`/`failed`, with time, turns, cost, tokens, tool calls,
  refused tools and stderr's tail; `interrupted` when its process was ended
  under it; `superseded` when the PR got a new head under it, with the same
  stats and the head it read (`was`); `diagrams`; `published`/`pushed`/`merged`/`reapproved`/`reasked`
  and their `not-*` refusals; `approved-again` (no run: your Approve again);
  `feedback-read` (no run: your Mark as read put 👀 on approvals with feedback);
  `approved` (your Approve on a review that found nothing blocking);
  `offered` for an offer; `notice`), `item` (every
  state change of an item), `board`
  (a card's column or button changed: `seen` on the first look, `move`,
  `action`, `left`), `plan` (why the agent leaves a PR alone — `idle` — what
  holds the queue — `held`/`released`, the usage hold below included, and
  `usage-released` when your Try now or Resume let go of it — what a head's re-approve check
  found, `reapprove-check`, and whether a reviewed PR's new head was the same
  change on a new base, `base-check`), `action` (each `act`, i.e. each
  click, with its result) and `agent` (start, stop, `on`/`off`, `settings`
  path by path). State changes are found by diffing in `main/agent/journal.ts`,
  run before every save (`openStore`'s `beforeSave`) and after every plan, so a
  new code path can't leave a hole in them; run events are written where they
  happen. Board lines use the same `boardStage` as the Board, over all PRs
  rather than the filtered ones, and only while the agent is on — pruning runs
  only then; their marks persist in `state.json` (`board`), so a restart logs
  what moved while the app was closed rather than every card again.
- **The agent's share of your Claude usage** (Settings › Agent › Limits). You
  work in Claude yourself, so the agent must not spend the whole window. Every
  run's stream-json carries `rate_limit_event`s (`readUsage` in
  `shared/agent-stream.ts`): `status` (`allowed` / `allowed_warning` /
  `rejected`), `resetsAt` and `rateLimitType` of the window that limits now,
  and `unifiedWindows` — `five_hour` (the session) and `seven_day` (weekly),
  each `{ utilization, resetsAt }`, `utilization` a fraction that may pass 1 —
  sent whenever a window's rounded percentage moves (absent for an API key).
  `usageHold` turns a reading into a hold: `rejected` until its reset, or a
  window at `limits.usageCap` percent or more (default 80, 0 off) until that
  window resets; `allowed_warning` alone never holds — it comes at Claude
  Code's own thresholds (75% of the week), and holding on it stopped every run
  for days. Runs in flight finish, so the cap is overshot by what they still
  spend — the reason `limits.parallel` stops at 5. A run refused by the limit
  ends with Claude Code's line, "You've hit your session limit · resets 9:50pm
  (Europe/Kyiv)" (a date past a day: "Nov 28, 10am", a year past New Year), in
  the result's text with `is_error` and `subtype: "success"`;
  `limitResetFromText` reads it in that zone, and the stream's own `rejected`
  reading wins when there is one. Only that error result is read, never the
  model's words: a PR can make a session write the line, and a hold stops
  every run — so the line must be the whole text, its year this one or the
  next, and no hold lasts past `MAX_USAGE_HOLD_MS` (8 days). Such a run is no
  failure card: it is `interrupted` (`usageRefused`, not counted as a cut —
  the hold keeps it from hitting the wall again), put back in line by the
  plan at once and `resumed` in its own session when the hold ends, like a
  run a restart cut short; a failure with a `retryAt`
  only ran into the same wall. It goes on with `LIMIT_RESUME_PROMPT` (`afterLimit`
  set at the requeue), which also tells it to start its review workflow
  again with `resumeFromRunId` — the `wf_…` its launch printed under
  "Transcript dir" — so the agents that finished come from the workflow's
  own cache instead of running again. The hold is `usageHold` in `state.json`, not
  memory — a restart used to start the queue straight into the limit — and
  holds every run, asked or not; a cap hold keeps the share it was set at
  (`usage`) and lets go once the cap is raised past it. A limit raised or
  reset sends no reading, so your Try now (on the Board and the popover) or
  Resume lets go of any hold early (`releaseUsageHold`, logged
  `usage-released`): one run goes first (`usageProbe`) and the rest wait
  until Claude lets it through — a reading that holds nothing, or a tool
  call — so a limit that still holds costs one run, not one per parallel
  slot, and its reading brings the hold back. Claude Code signed out is
  held the same way (`signedOutFromText`: its own whole `is_error` line —
  "Failed to authenticate…", "Not logged in…", "Invalid API key…", "OAuth
  token has expired…"): on 2026-12-03 an expired login failed every run in
  seconds, each a failure card, a toast and a try again that failed alike.
  Now the run is `usageRefused: "signIn"` — back in line, going on in its
  session with the plain resume prompt (nothing ran, so no `afterLimit`) —
  and the queue waits `SIGN_IN_RETRY_MS` (10 min; `usageHold.signIn` in
  `state.json`), since a sign-in sends nothing; when that ends, or on Try
  now after `claude auth login`, one run finds out first. `limits.costPerDay`
  (0 off, the default) holds new runs once the runs ended on the local day
  cost that many dollars at API prices (`costToday`: each run's
  `total_cost_usd` plus its diagrams' — on a subscription a measure of usage,
  not a bill), counted like `perDay`. `AgentState` carries `heldUntil` /
  `heldWhy` and `costToday` / `costPerDay`, and `agentSummary` words them once
  for the Board, the chip, the popover and the tray ("Claude's weekly usage at
  82% (agent cap 80%) — waits until Fri 10:00", "Daily budget reached ($20.40
  of $20)").
- **A Roomy card says each thing once** (`PrCard.tsx`): a coloured pill is a
  problem or news, a normal state is quiet or absent. While the agent's line says
  "Your move", the `Reviewer` / `Reviewed` / `Back to you` / `Review required`
  pills are left out; without that line one of them stays (`turnPills` in
  `shared/pr-filter.ts`; the amber "Required review pending" is a problem and
  always stays). Green CI is "✓ CI"
  (names on hover), failing and pending checks keep their badges. The age stands
  by the author, the last update is in its tooltip. Copy, ignore and review
  readiness show on hover or keyboard focus, and the host only when the list
  mixes several (`showHost`).
- **Task blocks** (`shared/task-prs.ts`, `components/TaskBlocks.tsx`): in Roomy
  a "group by parent task" cluster shows a block per Jira task — key, summary,
  Jira status, the task above it when the cluster's heading skips over that one
  (`hiddenParentOf`, said here once instead of on each card), one line per side
  (Changes, Tests) naming its PRs that have no card, and the cards. Open changes
  and open tests stand side by side in a block two places wide; the grid is
  dense, so a later one-place block may fill a gap. A block stands where its
  first PR does under the sort. Compact only puts a task's tiles next to each
  other; "Other" and a cluster split by "then by" stay as they were. Tests are
  told by the repository's name (`tests`, `test` or `e2e` as a word) or a
  `test:` title (`isTestPr`). The PRs with no card (merged, or open but not
  listed) are `DashboardResponse.taskPrs`: `main/task-prs.ts` searches titles
  for the listed keys in the background, only while Jira answers — every 10
  minutes, or a minute after the listed PRs change or a read failed — over the
  organizations of the host's repositories, never on a host whose GraphQL
  budget is spent. It needs `ISSUE_ADVANCED`; on a server without it the lines
  name listed PRs only. `byTask` keeps a stack one bottom-first run. A heading grouped by a Jira key opens
  that key (the epic) in Jira; the parent grouping's key pill is teal, a task's
  indigo. Blocks share their rows through subgrid (title, lines, cards), so the
  cards of a row start level, and every card of a cluster is as tall as its
  tallest one (`useEvenCards` measures it into `--task-card-h`).
- **Upsource reviews** (Settings › Integrations › Upsource, `Settings.upsource`)
  join the list as items of their own: `shared/upsource.ts` (Node-free) maps
  each open review you wrote or review into a `PullRequest` with
  `source: "upsource"` and the review itself in `pr.upsource`, so grouping by
  Jira key, search, the role and author filters, sorting, seen-state and
  ignoring work on it unchanged. Its GitHub fields hold neutral values (no CI,
  `canBeMerged` false, no stack), and the card, tile and Cozy row read
  `pr.upsource` (`UpsourceCard.tsx`); the copy, ignore, Jira-key and avatar
  controls both kinds of card carry live once, in `components/card-controls.tsx`.
  `main/upsource.ts` keeps the Hub permanent token encrypted like Jira's
  (`userData/upsource-token.enc`; a token with spaces or line breaks is refused
  before it is stored) and is the poller's `upsource` source:
  `getCurrentUser` (a guest answer is a refused token), `getReviews` (paged),
  `getUserInfo` over `POST <base>/~rpc/<method>` with `Authorization: Bearer`
  — https only, in settings and again before every call, one deadline per
  call that covers the body and one for the whole read, and an error before
  any answer names only its code, never the request. The source reads **in
  the background**, one read at a time, at most once per poll interval, the
  last list kept through a failure (the server is internal: off the VPN it is
  unreachable). The poller never waits for it: every tick that is not parked
  kicks it (forced on a manual refresh) and takes `current()` as it is, its
  `nextDueAt()` counts toward the tick's wake-up (so it is read on time with
  idle GitHub hosts or none at all), and a finished read calls
  `rebuildSnapshot()`, which runs once more after a tick in flight rather
  than joining it. `upsource:setToken` kicks a forced read itself — a read
  started with the old token is dropped and the new one follows — and does
  not wait for it (Settings closes only on its reply).
  The host pill "Upsource" comes from `toPublicConfig` and gets a no-budget
  reading (`resetAt` empty) for its green dot. Nothing GitHub-only may see a
  review: the agent and every GitHub action in `main.ts` read `githubSnapshot()`
  (`githubOnly`), the Board drops reviews, and `groupLaunchPrs` skips them, so
  "Explain all" / "Review all" never hand Claude an Upsource link.
- **No hook of a PR's repository runs for the agent.** A relative
  `core.hooksPath` (husky v9's `.husky/_`) resolves inside the worktree, so a
  hook there is the PR's own script. Every git command the app runs in a clone
  or worktree goes through `safeGit` with a fresh empty hooks folder
  (`withNoHooks`, `main/agent/drive.ts`) — the worktree's `fetch`, `worktree
  add` (post-checkout, reference-transaction) and `remove` included — and
  every session's environment carries `sessionGitEnv` (`main/agent/runner.ts`:
  `core.hooksPath` at the run's own empty `no-hooks` folder, no fsmonitor, as
  `GIT_CONFIG_*` entries that win over every config file), so neither a drive's
  `git commit` nor Claude Code's own `git status` runs one. The guard hook
  (`main/agent/hook.ts`) reads back every field of the guard file — a `subs`,
  `workDir`, `readDirs`, `sessionId` or `sessionRoots` that is there but
  malformed gives no file access at all, since a missing `subs` means every
  wrapper subcommand, and a folder list keeps absolute paths only (the run's
  `allowedTools` there feed refusal hints alone, never a decision, so a bad
  entry is dropped rather than refused) — and
  follows a drive's write through links (`checkRealWrite`): `checkDriveWrite`
  alone is lexical, and a link committed in the branch would lead it out of
  the worktree. A merge
  keeps the branch while open PRs build on it (`builtOn` in
  `main/agent/merge.ts`): gh's own delete can win the race with GitHub's
  retargeting and close them.
- **A repository with no checkout of yours is cloned by the agent**
  (Settings › Agent › "Clone a repository it has no checkout of", on by
  default; `main/agent/clones.ts`) rather than left with "No checkout": into
  `userData/agent/clones/<host>/<owner>/<repo>`, never your folders —
  blobless, one branch, no tags, no working tree, made under a `.partial`
  name and renamed when complete, one clone in the making per repository.
  The clone signs in through gh like the rest of the app: its own config
  resets the credential helpers and names `gh auth git-credential`, so a
  later fetch, a run's worktree and a drive's push use gh's token for that
  host and no credential manager opens a window behind the app. A plan does
  not wait on a missing checkout while cloning is on; the run clones after it
  holds its slot (a clone can take minutes). A drive's session has no
  network and a blobless clone lacks old file contents, so before a drive in
  such a clone the app runs the base diffs and the merge of the base
  (`prefetchForDrive`) and git fetches what they read. With the setting off,
  the PR waits with a reason that starts `NO_CHECKOUT_WHY`
  (`shared/agent-view.ts`), and every Board button that starts a run asks
  instead: "Clone and review" (re-review, fix, self-review; "Clone and try
  again" on a failed run) sends `enqueue` with `clone: true` — a yes, never
  a URL or a folder — and the run carries it as `item.clone`, kept by Run
  again and by a run the app's closing cut short while it cloned
  (`recoverInterrupted`). Which PRs lack a checkout comes from main as
  `AgentState.noCheckout`, worked out each plan only while the setting is
  off: the plan's idle reason reaches Your turn only, and "Re-review now" /
  "Self-review again" in the waiting column were refused for it. It is a yes
  for that one repository: the clone is the agent's own and stays, so later
  plans find it with the setting still off. While a run clones, its card
  says "Cloning <repo> first". A run that finds no checkout gets no
  `retryAt`: the plan holds such a PR back, so the try would never come. The clone and all
  git work in it — a run's worktree, a drive's base fetch and prefetch, the
  re-approve and base-only checks (`gitFor`) — run under `runGitLong`
  (30 min, not `runGit`'s 2): a large repository over a slow VPN would
  otherwise be cut short at the same point on every plan. Nothing cancels
  such a git yet, so switching the agent off lets it finish. The re-approve and base-only checks
  use an agent clone that is already there but never make one: they take no
  run slot, so a plan would start a clone per repository at once. The clone
  is a trusted checkout (`trustedCheckout` takes your folder or the agent's
  clone, whichever the run used), and a
  drive's push place is rebuilt after a restart there too: `recoverPushTo`
  lets `redirectingKeys` pass `credential.helper` from the clone's own
  config (compared by real path) only while its values are exactly the pair
  `cloneCommands` wrote (an empty reset, then gh's) — any other helper there
  is still a redirect.
- **An agent session reads its own folders only, and uses only the tools the
  guard names.** A PR's diff, description or comments can tell a review to
  read `~/.config/gh/hosts.yml`, `~/.ssh/*` or `userData` and quote it in a
  comment, which On posts unseen. So `checkToolUse` (`shared/agent-guard.ts`)
  holds `Read`, `Grep`, `Glob`, `LS` and `NotebookRead` to the guard file's
  `readDirs` — the run's working folder (`workDir`, now written for every
  kind of run: relative paths and a Grep/Glob with no path mean it), its
  payload folder and the plugin folders it mounted (`prd-user-skills`
  included; a skill reads its own files and Workflow script there) — plus
  Claude Code's own folder for the session, `<root>/<project>/<sessionId>/`
  under `sessionRoots` (`claudeSessionRoots` in `main/agent/runner.ts`:
  `projects` in its config folder, `claude` in its temp folder), where it
  spills a tool result too long to show and a background Workflow's output
  and tells the session to read them; another session's folder there is
  refused. `--restricted` refused that folder on its own (the session
  reading its Workflow's `journal.jsonl` to see why it stopped), so a
  restricted run also passes it with `--add-dir` (`sessionFolders`:
  `<root>/<projectDirName(cwd)>/<sessionId>`, made in advance — this
  session's only, never a root). `~`, `..`, a colon past the drive letter and an absolute Glob
  pattern or brace alternative outside those folders are refused. The hook
  passes `realRead` (links and junctions followed, Git Bash `/c/…` read as
  `C:\…`, 8.3 short names resolved), so a link the PR's branch carries is
  judged by where it leads — `--restricted` already keeps Read to the working
  folders, but that is Claude Code's rule and it judges a link by its name.
  A git flag that reads a file it names — `commit -F`/`-t`, `merge -F`,
  `blame --contents`/`-S`, `--pathspec-from-file`, `diff -O`, `ls-files
  --exclude-from`, any abbreviation git expands to one (`--fil=`) — is held
  to the same rule (`checkGitFiles`, an absolute path only), or `git commit
  -F ~/.ssh/id_rsa` would carry a key into a commit the app pushes; it is
  not refused outright, since a drive writes its commit message into its
  payload folder and commits with `-F` (`$(…)` and heredocs are refused).
  Any tool the guard doesn't name is refused (`SESSION_TOOLS` lists the
  harmless ones: `Skill`, `Agent`, `ToolSearch`, `TaskCreate`, `TaskUpdate`,
  and `StructuredOutput`, which a Workflow's agents answer through); a test
  pins that every tool the default `--allowedTools` lists grant is one the
  guard knows, so extend the guard before adding a tool to the defaults.
  One exception is narrow on purpose: the review skill's preflight. Its
  Workflow first runs a deterministic helper of the installed plugin
  (`skills/creatio-code-review/scripts/rereview-context.cjs`), found through
  Claude Code's `plugins/installed_plugins.json`; the helper writes the PR's
  data to `<tmp>/creatio-rereview-payload-*`, which later agents read. When
  a mounted plugin carries the helper, a review or re-review with a payload
  folder gets `preflight` in its guard file (`preflightFor` in
  `main/agent/runner.ts`), `Bash(node *)` and a temp folder of its own
  (`runTempEnv`: `<runDir>/tmp` as `TEMP`/`TMP`/`TMPDIR`), and
  `checkPreflight` / `preflightReadable` allow exactly: reading that one
  JSON file, reading inside a payload folder right under the run's temp
  folder, `node <helper> [--request-sha256 <64 hex>] < <request file>` and
  `node <helper> --digest <payload folder>`, and `node <helper>
  --file-list-part <payload folder> <n>` (since creatio-development 1.7.236
  the whole-diff Blocker hunt reads the helper's file list back this way;
  refused, it planned on the Context agent's list, and on crt-file-import-app
  #15 every run aborted with `review-failed`) — paths followed through links,
  any other `node` call refused. The request file is in the run's payload
  folder, or — since creatio-development 1.7.225, whose workflow writes it
  "to the system temp directory" as `creatio-preflight-<16 hex>.json` and
  passes the request's digest — exactly that name right under the run's temp
  folder, which the Write tool may then write too (nothing else there). The
  digest is passed on to the helper, which refuses a stdin that isn't this
  request; a Write of that name anywhere else is told the run's temp folder,
  since the workflow's agent can't read `$TEMP`. Every review aborted on
  2026-12-02 until this was allowed. The helper runs `gh` with your login on
  whatever PR the request names, so the request is held to the run's own PR
  and the keys the skill sends (`requestProblem`): `pr`, `dryRun`, `fresh`,
  `rereview`, `guidanceDocs`, `task` (text the helper only searches for a
  Jira key to read with `twg`) and `noTask`. A key the guard doesn't know
  refuses the request, and the workflow then aborts every review — so a
  plugin release that adds one needs it listed here (1.7.214 added `fresh`,
  `task` and `noTask`, and every review ended as "nothing to post" until it
  was). `status` stays refused: with it the helper posts a status comment,
  and agent runs ask for none. `node` never reads
  the session's own file, which it could rewrite or rename over after the
  check: the hook copies the checked text into `<runDir>/requests`, where
  the session writes nothing (`requestStore`), and hands Claude Code the
  command rewritten to read that copy (`updatedInput`), allowed by the hook
  itself (`permissionDecision: "allow"`): the guard built all of that
  command, and the copy is outside the session's folders, so Claude Code
  would otherwise ask for an approval a headless run can't give — and the
  review would abort. Nothing is locked, so a
  refused request can be corrected and run again. The temp folder is the run's own because
  your shared one keeps the payloads of every other review of the last day.
  Without this every review aborted at the preflight (`preflight-unverified`)
  and was reported as "Reviewed — nothing to post". The request's keys are a
  closed list (`PREFLIGHT_REQUEST_KEYS`): a plugin release that adds one
  (1.7.212's `task` and `noTask`) aborts every review again until it is
  listed. So such a stop never passes as a clean review: Claude Code's
  `task_notification` for a Workflow names its output file
  (`RunProgress.workflowEnd`), main reads the result there, in the session's
  own `tasks` folder only (`reviewWorkflowStop`), and a review whose workflow
  aborted or failed (`workflowAbort`) ends as "The review didn't run" — a
  failure with its one try again, no diagrams and no Approve. One stop gets
  no try again: `review-failed` whose `coverageError` is the workflow's own
  size stop, "whole-diff Blocker hunt too large: …; split the PR"
  (`tooBigToReview`, kept as `unread`). Another run on that head stops the
  same way, so it fails as `PARTIAL_REVIEW_WHY`, quotes the stop and passes
  `noRetry` to `failRun`. A hunt agent's own `coverageError` is free text —
  on creatio-ai-app-development-toolkit#380 it was mostly a refused shell or
  git call, and a gh error or turns run out read the same — so it keeps its
  one try again, and the card shows it, a line per slice (`coverage`): the
  bare `review-failed` said nothing about the files left unread. When
  those agents were on Sonnet or Haiku (`item.lightUnread`: by the Sonnet
  settings, or as the session's own model, read from its init event, since
  Settings may leave the model to Claude Code), that try goes on Opus
  (`item.onOpus`: the session's model is Opus and neither `reviewerModel` nor
  `model` is passed, so the workflow's agents inherit it): agents on Sonnet
  opened a few files and gave up, nine runs on #380 at ~$7 each. The card
  offers "Try again on Opus" (`retry` with `opus: true`) beside "Try again",
  which goes by Settings. A push is a new
  head and gets a review again.
- **A refused call is a wasted step, so the rules say what works first and a
  refusal says what to do instead.** Each refusal costs a step that re-reads
  the whole context (2026-11-25: 469 refused calls in 68 runs, ~16% of the
  main sessions' context tokens). `sessionToolRules`
  (`shared/agent-guard.ts`, appended by `agentRules` to a restricted run's
  system prompt from its own `--allowedTools` and the workflows its prompt
  names) says up front: one plain command per call, which programs a
  read-only run's Bash runs, Read/Glob/Grep instead of `ls`/`cat`/`grep`,
  the `gh` reads that replace git — only commands both the guard and the
  run's tools let through (`ruleAllows`; a test runs each through
  `checkBash`) — `twg -o json`, reading a spilled result rather than running
  the command again, the publish wrapper's usage (`PUBLISH_USAGE`: never
  `--help`, never read; it posts no status comment, so `statusComment:
  false`), and each skill workflow by its script path. That last one is why
  every review's first Workflow call said `not found. Available:
  deep-research`: the creatio-code-review skill says to start its workflow
  by name, a name its installer copies into `~/.claude/workflows`, which
  `--restricted` doesn't load — and the guard refuses names anyway
  (`checkWorkflow`). `skillWorkflows` (`main/agent/plugins.ts`) finds the
  `*.workflow.js` of the skills the prompt names. A Workflow's own agents
  don't get the rules, so every refusal carries its hint too
  (`readOnlyRefusal`, `refusedSyntax`, and the git, gh, wrapper, read and
  preflight-request refusals). Hints only explain: no decision depends on
  them, and the tests assert each hinted call stays refused — add a hint
  where the refusal is, never an allow. The rules ride on every step of
  every run: keep them short.
- **A session waits for its workflow by ending its turn, never by looking.**
  `claude -p` stays alive for background workflows and hands their result
  back as a new turn, yet sessions checked on theirs — the PR's timeline,
  a Glob of the payload folder — up to 98 times in one run, each look
  re-reading the whole context: on 2026-11-25 such waiting was 1,006 calls,
  ~23% of what the reviews cost, and one review spent $18 waiting on a $11
  workflow. `WORKFLOW_WAIT_RULE` (in `sessionToolRules`) says to end the turn
  once the workflow is launched, with no review of its own beside it, and
  that nothing the wrapper records shows on GitHub before the session ends.
  The guard backs it: in a read-only run, the same call by the same agent
  more than `REPEAT_LIMIT` (3) times in a row — the file tools and
  `gh`/`twg` reads, keyed by `repeatKey` with the hook input's `agent_id`
  (absent for the session itself; a workflow's agents are subagents with ids
  of their own, so its reviewers each reading the diff is no repeat) — is
  refused, with `repeatRefusal` telling it to end its turn. Only in a row:
  any other call in between starts the count over, so a re-read after other
  work or a retry after a failed `gh` is never held against it, and that
  day's loops were still caught (104 of 118 and 78 of 94 repeated looks).
  The count is one small file per agent in the run's `repeats` folder beside
  the guard file (`countInARow` in `main/agent/hook.ts`: the last call's hash
  and its run length, written through a renamed temporary file; missing or
  broken reads as a first call), cleared when the run starts; best effort, it
  only ever refuses. Not in a drive, where the same `git diff` rightly
  answers anew after an edit, and never the wrapper's writes or the
  preflight's node.
- **A review's own session only orchestrates its skill's workflow.** When the
  review or re-review prompt's skill has exactly one `*.workflow.js`
  (`skillWorkflows`; a full-context drive never), the session is told the
  whole call — `Workflow({ scriptPath, args })`, the args the app knows
  (`reviewWorkflowArgs`: the PR, `dryRun`, `keepRun: false`, with the
  wrapper `publish: true` and the wrapper as `publishCommand` — since
  creatio-development 1.7.214 a review with neither `publish` nor `dryRun`
  is a chat review that hands the wrapper nothing, and `dryRun: false` alone
  no longer publishes — `approve: true` pinned to the run's head
  (`approveHeadSha`; the workflow never approves without it, and since the
  app spelled the args out no agent review approved until it was passed —
  the opt-ins above still decide what goes out) and strict
  (`strictApprove: true`, a re-review too: the workflow approves only on its
  own `strictVerdict: approve`, which a lenient round with my threads
  resolved and no Blocker reaches),
  `statusComment: false`, `rereview: "threads-only"` for a run over the
  threads, `model`/`reviewerModel` for the Sonnet options) — and nothing
  else to do first: `orchestratorRules` replaces the plan, tool and Sonnet
  rules, so it starts the workflow, ends its turn, and once the result comes
  back finishes a re-review's thread work through the wrapper and writes the
  prd-result. The guard file then says `orchestrator: true`, and the hook
  holds the session itself (no `agent_id`; a workflow's agents come with one,
  `agent_type: "workflow-subagent"` — checked against claude 2.1.270) to it:
  `checkOrchestratorUse` refuses its reads of the PR's worktree, every
  Grep/Glob/LS, the Agent tool and any Bash but the wrapper and
  `gh api user`; and while the workflow it launched in this turn runs
  (`workflowLaunchedThisTurn`, from the hook input's `transcript_path` —
  only the run's own `<sessionId>.jsonl` — and `prompt_id`) every call is
  refused with `WORKFLOW_RUNNING_REFUSAL`. That needs no timer and no guess:
  a workflow's result comes only as a new prompt (`origin.kind:
  "task-notification"`) after the session ends its turn, so no call in the
  launching turn can see it — the 159 looks of #304's review were all in
  that turn. A launch that failed or was refused, or a later turn (a resume
  after a restart or the usage limit, which may start it again), holds
  nothing. Claude Code writes the transcript as it goes, so a call made in
  the very instant of the launch can slip past the hold; it still meets
  `checkOrchestratorUse`. On the evening of 2026-11-25 the sessions around the
  workflow were a third of the cost: $23 checking a brief's questions in the
  code beside the workflow, $20 waiting by looking ($15 of it in one review).
- **A run outlives an update or a Restart** (`main/agent/detached.ts`). A
  session's stdio belongs to a supervisor the app starts detached, never to
  the app: on stdin EOF a session waiting on its Workflow ends without the
  Workflow's result. The supervisor is the OS's own shell — `/bin/sh` on
  macOS and Linux (perl and python aren't promised), Windows PowerShell 5.1
  from System32 on Windows, .NET calls only, no cmdlet — `New-Object` is one
  too, so objects come from `[Type]::new` (PowerShell 5.0+); a PowerShell 7
  `PSModulePath` breaks module loading, so the supervisor runs without it,
  and a test keeps both Windows scripts cmdlet-free and ASCII. Its kill (Stop,
  the time limit, a Quit, the cap) ends claude's whole process tree —
  `KillTree`: System32 `taskkill.exe /PID <id> /T /F` through
  `ProcessStartInfo`, `Process.Kill()` only as the fallback — as Node's job
  object did for a child of the app; `Kill()` alone left claude's Bash and
  tool processes running. POSIX sends claude one SIGTERM and doesn't
  escalate: claude runs in the supervisor's own process group (`setsid` by
  the detached spawn; non-interactive sh has no job control), so a group kill
  would end the supervisor before it writes `exit.json`, and a process claude
  started outlives it unless claude ends it on SIGTERM.
  On Windows it is started through WMI — `Win32_Process.Create` via
  `[wmiclass]`, hidden (`wmiCreate`) — not as the app's child: Node puts its
  children in a job that ends them with the app, and a detached Windows
  PowerShell 5.1 (no console) does nothing at all (both checked on Windows
  11). The WMI call is asynchronous (`execFile`; it can take seconds, and
  the main thread must not wait): `launchDetached` returns its handle at
  once, the follower takes the pid when it comes (a refused launch ends the
  run as one that never started), and `supervisor.json` is written the
  moment it is known. Until then the run has none: an update's quit cuts it
  (interrupted, `inbox/kill` written — a supervisor WMI starts after all
  reads it on its first look), and a start that finds a `working` run
  without `supervisor.json` writes `inbox/kill` too before marking it
  interrupted. Accepted: such a late supervisor that is still ending when
  the resume reuses its folder could leave its `exit.json` there. A process WMI starts gets your default environment, not the run's,
  so the run's goes in `proc/env.bin` (NUL-separated, `windowsEnvBlock`),
  which the supervisor reads and deletes before it starts claude with it —
  `PSModulePath` and the session's git settings included. A launch WMI
  refuses, and a start that gives up a run with no `supervisor.json`, delete
  it themselves (`discardRunEnv`): no supervisor will, and mode 0600 means
  nothing on Windows. Never the app's
  binary: the NSIS installer stops every process whose path is under the
  install folder (`allowOnlyOneInstallerInstance.nsh`), and Squirrel swaps
  the macOS bundle.
  It is dumb and file-only, in `<userData>/agent/runs/<runId>/proc` beside the
  guard file, where no restricted session writes: `inbox/<seq>.in` (stdin, in
  name order, written to a temporary name and renamed), `inbox/close` and
  `inbox/kill`, `out.jsonl`, `err.log`, `claude.pid`, `alive` (every ~2 s),
  `exit.json` (`{code, killed, reason}`, its last write; `reason`, when it
  killed: `kill` — the app asked through `inbox/kill` — or `cap`); the app writes
  `supervisor.json` and `awake.json`. The app decides when stdin closes
  (`endsInput`, the child's rule), so a turn that ends while the app is away
  waits for it. claude is found on PATH by full path, absolute entries only,
  `.exe`/`.com` only on Windows (a `.cmd` would run through cmd.exe); its
  Windows command line is built with `quoteWindowsArg` into `args.txt`. A
  run the app never comes back to is killed after `SUPERVISOR_CAP_MS` (24 h).
  The follower reads that kill as timed out (`killEndsAsTimeout`), as it does a
  `kill` it never asked for itself — the time limit's kill a Restart overtook
  before `exit.json` — so neither is cut short and resumed; a kill it asked for
  (Stop, its own limit) keeps what it set, and an `exit.json` with no `reason`
  (a supervisor from an older build) reads as before.
  - **Stop.** A Quit (`agent.stop()`) asks every supervisor to kill and marks
    the runs interrupted, as before — they go on in their session
    (`recoverInterrupted`). Windows' `session-end` does the same. An update's
    quit or Restart (`stop({ keepRuns })`) detaches the handles instead: the
    items stay `working` on disk, and so does one being taken up or past its
    session (diagrams drawn); one still getting ready (no session yet, its
    `proc` wiped when it went `working`) is interrupted.
  - **Start.** A `working` item with a `supervisor.json` is taken up
    (`reattach` → `attachDetached`): its output read from the start without
    calling `onProgress` (an old usage reading would bring back a hold you
    let go of), then followed. Live means the pid is alive **and** its command
    line names the `proc` folder (`readCommandLine`: `ps`; on Windows
    Win32_Process through `[wmisearcher]` in Windows PowerShell 5.1, its
    output set to UTF-8 first — a redirected stdout is the OEM code page
    otherwise, and a userData path outside ASCII never matched; there the
    folder is matched as the supervisor's line quotes it, inside a
    PowerShell string literal with its `'` doubled, case-insensitively) —
    the heartbeat decides only when the command line can't be read. Ended meanwhile, its
    end goes through `finishRun` like any run's, its cost spent once (the
    `counted` mark) — spent before anything can give its result up: settings
    still unreadable at its end (read again six times, `settingsRetryMs`, past
    main's 5 s failed-read memo) mark it interrupted, and the resume wipes
    `proc`, the mark with it. A supervisor gone with no `exit.json` is `lost`:
    `cutShort` calls it cut ("its supervisor ended without saying how the
    session ended" — also seen while the app looks on), and it goes on in its
    session. A re-attached run's end waits for the first snapshot and reads
    its PR and the settings then; its time limit carries on from
    `awake.json`; keep-awake follows the `running` map, which it rejoins. A
    run going on with your answer keeps that through the restart
    (`answeredRun` on the item, so `stopMovedRuns` still leaves it alone),
    and a paused run who paused it (`pausedBy`: `agent` or `you`, set by
    `pauseRun`, cleared on resume and at the run's end), so resuming the agent
    still lets go only of the runs it paused.
  - **Trust.** What the session recorded through the run's wrapper while the
    app was away is trusted like a record made while the app looked on: the
    app reads the folder only at the end either way, and the same session
    wrote it. (A resumed run is a new session, so its folder is still made
    afresh.) A re-attached drive's `pushTo` is memory-only and gone: it is
    rebuilt at the drive's end with `recoverPushTo`, `recovered` (pushed only
    on your click), or the drive starts over (`startDriveOver`, shared with
    the resume path). `out.jsonl` and `exit.json` are files at rest: a
    restricted session can't reach `proc`, but a full-context drive writes
    anywhere and could forge its own stream there (a result, a cost, a usage
    reading) — no more than its stdout could say, and its push still goes
    through `recoverPushTo` and your click.
  - **Giving up never leaves a second session.** Every path that calls a
    taken-up run interrupted or lost writes `inbox/kill` first, and the
    settings and the PR are read at the run's end, not at the attach — right
    after an installer they may be unreadable for a moment. A supervisor
    that is gone reads no `inbox/kill`, and its claude may live on (POSIX:
    the background subshell outlives the sh; Windows: claude.exe outlives
    PowerShell). So reattach's give-up and a lost run's end — one helper,
    `giveUpSession`, the kill request and the direct end together — and every
    resume (which wipes `proc`, `claude.pid` with it) first end that claude
    directly (`endOrphanedClaude`): only the process in `claude.pid` that is
    alive and whose command line names the run's session after
    `--session-id` or `--resume` (`claudeNamesSession`) — SIGTERM, then
    SIGKILL after a grace; `taskkill /PID <pid> /T /F` on Windows. A reused
    pid, an unreadable command line or an item with no session is left to
    `inbox/kill` alone; an ended one is logged `run/orphan-ended`.
  - **Quit or keep.** `main/quit-runs.ts` holds the latch: the native
    autoUpdater's `before-quit-for-update` and the Restart item set it,
    `before-quit` stops the agent with it and consumes it, and the window
    shown or focused again resets it (beside the tray's `cancelQuitting`) —
    an aborted update's quit otherwise left a later plain Quit keeping the
    runs. An aborted update quit while the window stays hidden is not seen.
  - **Version skew.** After an update the new build's `hook.js` and
    `capture.js` judge the old run's `guard.json` and `run.json`: keep those
    formats readable by the next build (a field added is fine, one renamed
    must be read both ways).
  - **During the update** the guard hook and the publish wrapper, which run
    the app's binary, can't start. `hookCommand` ends in `|| exit 2`, so a
    hook that fails or can't start refuses the call; Claude Code would
    otherwise let any exit status but 2 through (checked through `sh -c`: a
    missing binary and a crash give 2, an allow stays 0). Not checked: which
    shell runs hooks on Windows — `||` and `exit 2` parse in Git Bash and in
    cmd alike.
  - **Downgrading while runs live is unsafe.** A build without this feature
    marks the `working` items interrupted and resumes their sessions beside
    the live ones, two sessions in one worktree. Quit first, which ends them.
  - **Unverified on Windows**: a real NSIS update with a run in flight, and
    the Restart item in the running app. The UTF-8 output of the
    command-line read, the direct kill (`taskkill`), the supervisor's tree
    kill (`KillTree`), `[Type]::new` in place of `New-Object` and the
    asynchronous WMI launch came after the Windows 11 checks and have not run
    there yet (both scripts parse in PowerShell's parser, and the supervisor
    ran under pwsh 7 on macOS, where the `Kill()` fallback ended its stand-in).
- **The computer's sleep doesn't end a run.** On 2026-11-26 six runs started
  in a short wake from Modern Standby, froze with the system, and were all
  "Stopped after 120 min" at the next wake — two hours of sleep and a few
  minutes of work, their reviews thrown away. A run's time limit is an
  `awakeDeadline` (`main/agent/runner.ts`): a step every 30 s counts at most
  two steps, so a frozen stretch adds one step, not its length. And while a
  run works on mains power, `main.ts` holds a `powerSaveBlocker`
  (`prevent-app-suspension`; Settings › Agent › "Keep the computer awake
  while a run works", `keepAwake`, on by default), released once no run
  works, on battery or with the setting off. The decision is
  `createKeepAwake` (`main/keep-awake.ts`, unit-tested with its calls
  injected): the setting is read only while a run works on mains power, at
  most once per `KEEP_AWAKE_SETTING_TTL_MS` (30 s) — the agent pushes its
  state every quarter second — so turning it off mid-run takes hold within
  that, and one that can't be read is off. A run a restart took up keeps
  the awake time it had used (`awakeDeadline`'s `elapsedMs`). Modern
  Standby may still sleep on a lid or power button — the awake deadline is
  what keeps such a run. `main.log` records each system suspend (with the
  runs working) and resume.
- **Except a drive on your own PR, with full context** (Settings › Agent ›
  "Your PRs: full context", `permissions.fullContextDrive`, on by default).
  Its diff and comments are yours and your reviewers', so it runs with your
  own Claude setup: `RunSpec.isolation: "full"` drops `--restricted`,
  `--strict-mcp-config` and `--tools` (your settings, permission mode,
  CLAUDE.md, hooks, plugins and MCP servers load; the drive's `--allowedTools`
  only add to yours; only the `prd-user-skills` plugin is mounted on top), and
  the guard file says `mode: "full"`, with no `readDirs`. `checkFullToolUse`
  then turns into a denylist of writes to GitHub — `git push` (also through
  `sudo`/`env`/`sh -c`, a `$(…)`, a `-c alias.`), `gh pr|issue|repo|label|…`
  writes, `gh api` with a non-GET method, fields (but a GraphQL query) or
  `--input`, and any tool of a GitHub/GHE MCP server but its reads — and
  `checkRealWrite` lets writes land anywhere. This is best-effort against a
  model that forgets the rule, not against a script that hides the call; the
  hard boundary is still `sessionGitEnv` (no credentials, every remote
  rewritten), and the app still pushes and posts the replies itself. Reviews,
  briefs, re-reviews and the after-merge run never run full.
- **The look** (Settings › Appearance › Style, `Settings.uiStyle`): `flat`
  (the default), `neumorphism`, `softui`, `claymorphism`, `neobrutalism`, `bento`,
  `glassmorphism`, `terminal`, `paper` or `creatio` — one list in `shared/ui-style.ts` (`UI_STYLES`, Node-free,
  read by settings validation, the IPC check, the Settings menu and the
  renderer) — a second axis next to
  light/dark, so each works with both themes. The renderer sets
  `data-ui="<style>"` on `<html>` (none for flat; `renderer/src/ui-style.ts`,
  also cached in localStorage so a restart does not flash the flat look) and
  `styles.css` keys every rule on it. Neumorphism: canvas and surface one
  colour, cards, panels and framed buttons raised by a light and a dark
  shadow, fields and segmented wells pressed in. Soft UI (`softui`): neumorphism made of pills and
  big-radius slabs with a faintly convex face (a `background-image`, so a
  hover there changes the shadow, not the fill), a warm grey or deep
  charcoal canvas, and one orange accent — the chosen segment an orange
  glowing pill, the focus ring, `accent-color`. Claymorphism: a pastel
  canvas, lighter cards with big radii puffed up by a drop shadow and two
  inner shadows, buttons as small clay pills, the chosen segment a pastel
  accent. Neobrutalism: a loud canvas, thick ink outlines and hard offset
  shadows with no blur, buttons that drop onto their shadow when pressed, the
  chosen segment a bright yellow (its children inherit the dark text, or a
  count with its own colour class vanishes on it in the dark theme), and a
  near-white ink in the dark theme. Bento grid: borderless cells with big radii,
  and in the card grids (`data-pr-grid` on `PrList`'s two grids) every fifth
  card / seventh tile spans two columns with dense packing — Roomy's only
  from `md`, where it has two columns, or the span would invent one.
  Glassmorphism: a fixed backdrop of soft colour blobs and
  translucent cards, panels and the table with a backdrop blur. The blobs
  (a fixed `.glass-backdrop` layer) drift slowly, but in steps:
  `renderer/src/glass-drift.ts` moves them a few pixels once a second through
  custom properties on that layer alone, stopped while the window is hidden or
  reduced motion is on — a CSS animation would re-blur every card each frame.
  Their path runs on the drift's own clock, not the wall clock: it advances
  only while they move and is kept in localStorage (`prd:glass-drift-ms`), so
  a hidden window or a restart resumes exactly where they stopped; only a
  switch to Glassmorphism from another look (`applyUiStyle`) starts it over.
  Every split button (`data-split`: the Claude button and the group
  heading's) keeps the inner corners of its two halves square in every look,
  since each look's frame rule rounds every button on all four corners.
  The table's sticky actions column takes no fill (any fill or second blur
  showed as a lighter stripe). Terminal: a monospace TUI — every corner
  square but the avatars', single-line boxes, no shadows, what is on or
  chosen in inverse video, double-line menus and dialogs; dark is phosphor
  green with scanlines as a static background image on `body`. The font
  makes text wider than the other looks', so the Cozy columns truncate
  sooner. Paper: Notion-like warm greys, serif headings (`h1`–`h3` only),
  framed buttons as ghost buttons with a grey hover, grey wells for fields
  and segmented controls, and the Cozy table with rules between its columns.
  Creatio: Creatio Freedom UI's language — Montserrat (bundled,
  `@fontsource-variable/montserrat`, imported in `main.tsx`; its faces load
  only once a rule names the family), navy text, the violet wallpaper as
  `body`'s background framing `#root > div` as a rounded workspace,
  frameless toolbar buttons with a light-blue hover, segmented controls as
  uppercase tabs with an orange-red underline, underline-only fields. The
  status colours (stripe, pills, the fuchsia "Needs you") stay Tailwind's in
  every look. Dropdowns are `components/Select.tsx`, never a native
  `<select>` (a test scans for one): a select's popup is the operating
  system's — on macOS a system menu with a blue highlight — and no look
  reached it. It takes a select's `value`, `onChange` and `<option>` /
  `<optgroup>` children, draws a `role="listbox"` through `useAnchoredMenu`
  like the other menus, and its button is as wide as its widest option.
  The rules sit outside Tailwind's layers so they beat the
  utilities; a new card or panel that should take part needs `shadow-tile`
  or the `rounded-xl border border-line` panel shape. The switch applies at
  once and persists over `style:set`, like the theme. In the plain-browser
  mock, `?ui=<style>` previews them (with `&buddy=review` for nine PRs, enough to
  see the bento grid). After an update the styles are offered once in place
  (`StyleOffer.tsx`, `?styleOffer=1` in the mock): each button applies its look
  at once and the card stays open; closing it ends the offer for good. It
  appears only once the app takes clicks (`waitUntilResponsive` in
  `App.tsx`: past the first snapshot, three quick round trips to main and
  window timers in a row — a timer, not a frame: rAF follows the frame rate,
  which a window that is not in front can lower) — a start keeps main busy for seconds, and on
  macOS every click goes through main, so a card shown at once ignored them.
  `shared/style-offer.ts` decides at start, before "What's new" is seeded —
  no What's new record means a fresh install, settled as done — and the record
  lives in `userData/style-offer.json`, not in `whats-new.json` (rewritten
  whole per version) or `settings.json`.
- **No always-running animation in the renderer.** An `infinite` CSS animation —
  including Tailwind's `animate-pulse` / `-spin` / `-bounce` / `-ping` — keeps the
  compositor producing frames for as long as the app is open, and Electron
  launches with `MacWebContentsOcclusion` disabled, so they keep coming even while
  the window is hidden. In v1.12.0 one 2x2px `animate-pulse` dot in the header
  was the renderer's only such animation, with `PR Dashboard Helper (GPU)` sitting
  at ~33% CPU permanently on a packaged build (removing it took a dev instance
  from 6.9% to 0.0% at idle; the dev-vs-packaged spread was never attributed, so
  treat ~33% as the observation that started this, not as a measured delta). Use
  a **finite** animation remounted via a React `key` when the underlying event
  fires — see `.live-beat` in `styles.css` (one
  blink per snapshot), `.claude-glow` (three breaths of a PR card's corner
  glow when a Claude session on it starts working) and `.claude-attention`
  (a session waiting for you: a fuchsia wash over the whole tile and a ring
  that is the tile's own outline, `data-needs-you` — an inset ring followed
  the frame's inner corners, which the thick accent edge skews — both lit); only their own layer's `opacity` animates, so
  nothing repaints per frame. **The one exception that runs on** is that
  tile's size pulse (`startPulse` in `ClaudeButton.tsx`, a transform-only Web
  Animation with `iterations: Infinity`): it pulses until a click in the tile
  answers it (`needs-you.ts`, per session, cleared once it stops waiting) and
  runs whether or not the window has focus — a window beside the app you work
  in is where it is for — but is paused while the page is hidden (in the
  tray, minimized), so it never draws for nobody. The tile scales about the centre of its Claude button and the
  button scales back by the inverse, so "Needs you" stays still and easy to
  hit. A test pins the pause; the guard scan below cannot see a Web
  Animation, so a new one needs the same gate. Which PRs ask for you is one
  rule, `renderer/src/needs-you.ts` (the shown session waits and its tile
  wasn't clicked since); while such a tile is out of sight — scrolled away
  or in a collapsed group — `NeedsYouPill` shows "✋ N need you ↓" and a
  folded group's heading a fuchsia count, both pulsing in size the same way
  (`usePulse`, same gate). Nothing scrolls by itself (with
  several such tiles it would jump between them): a click on the pill goes
  to the nearest one, below first, opening its group if folded. Key it on something monotonic per event: `App.tsx` uses a
  snapshot counter, because `snapshot.fetchedAt` is
  the *oldest* host's stamp and stalls. A guard test in `tests/run-tests.cjs`
  scans `.ts`/`.tsx`/`.css`/`.html` under `src/renderer` for
  `animate-{pulse,spin,bounce,ping}` (bare or arbitrary-value) and for literal
  `infinite` iteration counts, so this can't regress unnoticed. The scan does
  not see a dependency's stylesheet: mermaid's ships an endless dash animation
  for edges marked `@{ animate: true }`, so the diagram guard refuses `@{` and
  `.agent-diagram svg *` sets `animation: none`.
  Related: `backdrop-blur` on the sticky header is free at rest but multiplies
  the cost of anything animating beneath it (~3x in one dev-instance A/B) — keep
  animations under it short and finite. A JS timer that restyles a layer under
  a `backdrop-filter` is an animation under this rule too, though the guard
  test cannot see it. The one allowed exception is `glass-drift.ts`
  (Glassmorphism's backdrop): about one step a second, only while the document
  is visible, and off under reduced motion — a new one needs the same
  justification, not a `setInterval` in place of a CSS animation.

- **The Refresh show** (all four views; `renderer/src/refresh-show.ts`, the
  dust in `refresh-flow.ts`, the timing in `shared/refresh-show.ts`): on a
  forced refresh the cards, tiles or rows fall out of the window, dust streams
  off GitHub's mark on a canvas while the poll runs, and then all of it settles
  into the new ones, from the bottom row up. `shapeOf` reads a piece's own text
  lines, icons and edges from the DOM, so the dust lands where its content is
  and the real piece fades in over it. It is finite by construction: it starts
  only from `refresh()`, draws only until the poll ends, and after
  `MAX_STREAM_MS` brings the old pieces back even if the poll hangs. It never
  touches React's elements but through Web Animations and the list's own inline
  styles, and every exit (a click on the stage, a hidden window, a resize,
  another view or Settings) goes through its one `end`, which must leave the
  list as it was. `.refresh-list` has no box (`display: contents`) outside the
  show. A view's pieces are `PIECES`: a new view needs its own there. Reduced
  motion, a hidden window or no piece on screen: no show. Windows turns
  animations off for an RDP session whatever the user chose, which Chromium
  reads as reduced motion, so `main/windows-motion.ts` reads the user's own
  setting at start and, while it allows animations, passes Chromium
  `--force-prefers-no-reduced-motion` (a change of that setting takes effect
  at the app's next start). The first load
  plays it too (`startLoadingShow`, from `App.tsx`'s `firstLoad` effect), from
  the stream on, while there is no data, error or empty host list: the dust
  settles into `placeholderRects`, a rough layout of the current view, until
  the first snapshot. Three things differ there, since there is no list to give
  back: a resize (a window restored maximized) reopens the stage instead of
  ending the show, a click does nothing until the data is in (but on the
  Board, whose cards of the saved state are there under the show), and
  `MAX_LOADING_MS` ends it in the plain "Loading…". Data that is there within
  `LOADING_AFTER_MS` (a window opened again) shows with no animation.
  `?buddy=review&refreshMs=4000` in the mock plays a refresh, `&loadMs=8000`
  the first load.

## Windows release signing

GitHub Actions Release signs Windows builds using `WIN_CSC_LINK` (base64 PFX)
and `WIN_CSC_KEY_PASSWORD` secrets. `forceCodeSigning` is required in CI. Before
upload, `scripts/verify-windows-release.ps1` checks the app and installer against
`build/windows-signing/PR-Dashboard.cer`, checks timestamps and updater publisher
verification, then stages dash-named assets with `WINDOWS-TRUST.md` and
`Install-PR-Dashboard-Trust.ps1`. The user-run script pins the certificate SHA-256,
checks validity before importing, and installs trust in CurrentUser only. Keep private
keys outside Git and the renderer. Certificate rotation must update the secrets,
public certificate and documented fingerprint together. Self-signed trust is a
one-time user action; do not claim it guarantees no SmartScreen warnings.

`build/installer.nsh` adds an unchecked finish-page trust option; trust is never
an install hook. Silent installs and updates skip it. `win.extraFiles` embeds the
public certificate, trust script and instructions in `windows-signing/`. The finish
action uses `StdUtils.ExecShellAsUser`; `-FromInstaller` refuses an elevated token
so a shell fallback cannot change the administrator's trust. Separate release
assets remain the alternative. Uninstall does not remove user-managed trust.

Auto-update does not need that trust. electron-updater accepts a downloaded
installer only when Windows calls its signature Valid, so on a machine without
the trust every update was downloaded and thrown away. `main/update-signature.ts`
wraps the NSIS verifier (`verifyUpdateCodeSignature`, set in `updater.ts` on
win32): it accepts one more case — the signature is intact, the only fault is
the untrusted root (`StatusMessage` compared with Windows' own text for
CERT_E_UNTRUSTEDROOT, since it is localized), and the signer certificate's
SHA-256 is `PINNED_SIGNER_SHA256`. HashMismatch, no signature, another signer
and a Valid signature all go to electron-updater's verifier unchanged. The file
path reaches PowerShell through the environment, never the command line, and
is compared with the signed file's path inside PowerShell (`samePath`): stdout
comes back in the OEM code page, so a profile folder with non-ASCII letters
would garble a printed path. The probe runs without `PSModulePath`, which an
inherited PowerShell 7 value would break, as electron-updater's own call does. A
test pins the constant to `PR-Dashboard.cer` and to the trust script, so a
rotation updates all three; a release signed with a new self-signed key is
refused by every older release's pin, so its users install it by hand once.
Releases 3.4.1 and older have only electron-updater's check: they need the
trust script or a manual install once.
