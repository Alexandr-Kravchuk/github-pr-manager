# PR Dashboard

A **desktop app** (Electron) for tracking pull requests across **GitHub** and
**GitHub Enterprise** in one place. It shows an always-current list of PRs where
you're involved — author, requested reviewer, or a PR you have already
reviewed — and highlights what needs attention:

- ✗ **failing CI** — individual named checks (unit tests, Sonar, etc.) are shown by name;
- ✦ **new comments** — comments added since the last time you viewed the PR
  (switchable off in Settings — see [Track new comments](#track-new-comments));
- 💬 **approval-body feedback** — your own PR stays red when a human approval
  contains more than a plain acknowledgement, even with comment tracking off.
  Unknown prose is conservatively held for acknowledgement. Process it, then
  add 👀 (EYES) to that specific review as the PR author, after its last edit.
  Another user's reaction does not count. A later plain approval from that same
  reviewer also clears it; pushes, author replies, marking seen and re-requesting
  review alone do not. This uses the latest opinionated review
  per reviewer (up to the existing 15-reviewer query cap), not semantic analysis
  or proof that a code change implements feedback. Two formats are read by their
  structure instead of being held: the dashboard's own approvals (Approve,
  Approve again, re-approve) carry nothing to act on, and a creatio-code-review
  approval holds the PR only when it lists findings (Blocker / Major / Minor
  items) — their points are shown. On the Board such a PR is in **Your turn**
  as "Approved with feedback", with **Mark as read 👀** (the app adds the 👀
  for you, on the approvals the card shows only), **Let the agent address it**
  (its commits always wait for your Push), or the review on GitHub.
- 💬 **unresolved comments** — how many threads still need to be resolved;
- review state (approved / changes requested / review required), drafts, author, last update.

![PR Dashboard](assets/screenshot.png)

Cards can be grouped by repository, by issue, or by **parent Jira task** (see
[Jira](#jira-optional--parent-task-grouping) below), and are colour-coded down the
left edge (red = needs attention, green = ready to merge, yellow = CI running,
purple = your review is requested). One-click **filters** (needs attention, failing CI, new comments,
ready to merge, drafts) and a search box narrow the list, and **Hide my
approvals** takes away the PRs you already approved that aren't waiting on you
again; a **status buddy** in the header reflects the overall mood at a glance,
and any PR you don't care about can be **ignored** and tucked behind an
"Ignored" filter. Light / dark / system **theme** follows the OS or can be
pinned in Settings.

With filters active, the role switch shows the matching count followed by the
default count in parentheses for each role. The default counts exclude drafts
and ignored PRs. When both counts are zero, the switch shows `(0)`.

The header carries a **display switch** (the three icons next to Refresh) with
three variants of the same list:

- **Roomy** — the full cards, everything on screen without a hover. The default.
- **Cozy** — one flat table, sortable by **any** column (signal, PR, author,
  role, review, CI, unresolved threads, age, last update). Click a header to
  sort, click it again to reverse; grouping and the sort dropdown hand over to
  the columns while this variant is on. The **Pull request** column is
  resizable — drag the grip on its right edge (arrow keys work too,
  double-click resets it) — and every column has a minimum width, so a window
  too narrow for all ten scrolls sideways instead of squeezing them, with the
  scrollbar kept on screen and the header row pinned while the rows scroll.
- **Compact** — the same cards shrunk to small tiles, five or six per row on a
  laptop screen. The title is clamped to two lines; under it one row of small
  marks carries the rest: the author, your role (**A** author, **R** your review
  is requested, **✓** you already reviewed), where the review stands
  (**✗** changes requested, **○** nobody has looked, or the approvals tally
  `2/2`), then **↩** back in your court, **↳** stacked on another branch,
  **✦** new comments, **⚠** merge conflict, **💬 N** unresolved threads, and the
  CI state on the right. Every mark has a tooltip, and hovering the tile itself
  gives the full detail.

The choice is remembered between launches, as are the filters and the column
sort.

It is **per-user and single-identity**: tokens are read from the
[`gh` CLI](https://cli.github.com/) you're already signed into — there is no
OAuth flow and **nothing is stored** by the app. Settings (hosts, repos, refresh
interval, theme) live in the OS user-data directory, never in the repo.

## Tech stack

Electron · Vite + React 19 + Tailwind CSS v4 (renderer) · TypeScript · Node
(main) · GitHub GraphQL API · `electron-updater` for auto-update.

## How it works

- The **main process** runs a single poller that queries every configured host
  (one GraphQL request per host — `author:@me` + `review-requested:@me` +
  `reviewed-by:@me` + team-review requests, merged via aliases). Each alias adds
  roughly a dozen rate-limit points, so a host with a couple of repos and a few
  team memberships runs ~70–85 per tick; the poller spaces expensive hosts out
  and backs off further as a host's limit runs low.
- `reviewed-by:@me` is not redundant: GitHub clears the review request as soon as
  you submit a review — even a plain "Comment" review — so without it a PR you
  reviewed disappears from the dashboard just as the author starts addressing
  your comments. Such a PR is tagged **Reviewed** and stays quiet until it comes
  back to you (new comments or a new push since you last looked; with
  **Track new comments** off, a new push alone).
- The **renderer** (the dashboard UI) talks to main only through a typed
  `window.api` bridge (`contextIsolation` on, `nodeIntegration` off). It gets the
  initial snapshot via `invoke`, then live updates pushed on every real change —
  no client-side polling.
- **Tokens** are resolved per host from `gh auth token --hostname <host>` at
  fetch time. The host is derived from the GraphQL URL, so the same logic covers
  github.com, Enterprise Cloud (`*.ghe.com`) and Enterprise Server.
- The **"seen" state** (for new-comment detection) is stored in the user-data
  directory, so it survives restarts.

## Prerequisites

1. Install the GitHub CLI: <https://cli.github.com/>
2. Sign in to each host you want to watch:

   ```bash
   gh auth login --hostname github.com
   gh auth login --hostname your-tenant.ghe.com
   ```

   The token needs the **`repo` scope** (for private repositories).

## Jira (optional — issue titles + parent-task grouping)

The **Group by parent task** view clusters your review PRs under the Jira issue
they belong to (e.g. subtasks `ENG-1234`, `ENG-1235` sit under their parent task),
and both grouped views title their headings with the issue's summary
(`ENG-1234 · Retry transient network errors`) instead of the bare key.

**With the Atlassian `twg` CLI (recommended).** If `twg` is installed and signed
in (`twg login`), open **Settings → Jira** and enter the **Site URL**
(`https://your-org.atlassian.net`) — that's all. The dashboard reads Jira through
twg the way it reads GitHub through `gh`: twg signs in with OAuth and renews its
own session, so there is no token to create or replace. If twg's session ends,
the dashboard shows a **Sign in with twg** button that opens a terminal running
`twg login --force`.

**With an API token (fallback).** Used when twg isn't installed or can't sign in:

1. Create a **read-only API token** at
   [id.atlassian.com](https://id.atlassian.com/manage-profile/security/api-tokens).
   A scoped token with just the **`read:jira-work`** scope is enough; a classic
   (unscoped) token also works. (Scoped tokens are routed through the
   `api.atlassian.com` gateway automatically; classic tokens use the site URL.)
2. In **Settings → Jira**, enter the Site URL, your **account email**, and the
   token.

The token is encrypted by your OS keychain and kept out of `settings.json`.
Atlassian API tokens expire; when Jira starts rejecting the token the dashboard
says so in a banner (and once as a desktop notification) with a link to create a
new one, and stops sending the rejected token until you replace it or correct the
account email or site. Issue keys
are parsed from PR titles/branches; if grouping stays empty the dashboard shows
why (the account can't read the issues, or the PRs aren't subtasks).

## Develop

```bash
npm install
npm run dev      # Vite dev server (HMR) + Electron
```

Repository agent skills live in `.claude/skills/`. Codex discovers the same
skills through the tracked `.agents/skills` symlink, so additions and edits
need no separate sync or install step. Keep new skills in
`.claude/skills/<name>/SKILL.md`. If a skill does not appear in an existing
Codex session, start a new session in this repository. On Windows, enable Git
symlink support (`core.symlinks=true`, with Developer Mode or permission to
create symbolic links) so the link is checked out as a directory link.

To work on the UI without `gh` or the network, use the fixture mode: set
`PRD_MOCK=1` (canned PRs in Electron — cases live in `src/main/mock.ts`, switched
live via a `.prd-mock` file), or run the renderer alone in a browser and let
`dev-mock.ts` stub `window.api` (`?buddy=sad|curious|sleeping|showcase` picks a
fixture set). The screenshot above is the `showcase` set.

On first launch the dashboard is empty — open **Settings (⚙)** and add a host:

| Field        | Description |
| ------------ | ----------- |
| `label`      | Name shown in the UI (host badge + host filter). |
| `graphqlUrl` | github.com → `https://api.github.com/graphql`; Enterprise Cloud → `https://api.<tenant>.ghe.com/graphql`; Enterprise Server → `https://<host>/api/graphql`. |
| repos        | Repositories in `owner/name` form, one per line. |
| All repositories | Search the whole host instead of the list: every open PR you opened, are asked to review (you or one of your teams) or have reviewed, wherever it is. Off by default; the list is kept but ignored while it is on. |
| PRs per search | How many PRs each search returns (1–100, default 25). Each search — yours, review requests, each team, reviewed — is capped separately, so raise it if PRs seem to be missing. |

The Settings screen also shows whether `gh` is installed and signed in for each
host, with the exact `gh auth login` command if not.

**Settings → Integrations → Claude** has three independent switches under
**Automatic review publication**. They authorize **Approve** and **Request
changes** under your GitHub account for reviews launched by PR Dashboard with
Claude or Codex. A pending, missing, or unverified Copilot Code Review is a
readiness note and does not block an otherwise eligible, authorized verdict.
**Approve** starts on. **Request changes** and **Review
comments with inline findings** start off. The inline findings switch permits
a **Comment** review for other verdicts. Saved settings keep their values.
Turn a switch off to revoke its permission for new launches. The built-in Agent
checks the same switches before it publishes a formal verdict automatically:
without its switch, a verdict goes out as a comment with a note, and an
automatic re-approval waits for your click. An explicit manual Publish still
works. Reviews of your own PRs and drafts never get the permission. The old group-only approval preference
does not carry over to these switches.

With the integration enabled, open a Jira group's menu and choose
**Review all in Codex** to open one Codex Desktop chat with a prepared prompt.
Send it to start one read-only subagent per PR awaiting your review. The
parent runs a local Node.js coordinator to render each reviewer prompt from
the assignment file and check that every assigned PR returned one result.
The parent chat reports each reviewed head SHA, findings, verdict, and
GitHub review link or reason the verdict stayed in chat. Each subagent can submit its own
eligible review after the read-only review step when the matching publication
switch is on. If the head changed or the reviewer already reviewed that SHA,
the subagent skips publication and the parent reports why.

Open **Review readiness** on a GitHub PR card, or the info button next to
CI in the table or tile, to read Copilot and CI evidence for the displayed
head SHA. Pending, canceled, absent, and inaccessible results are shown
separately. A Copilot request with no commit SHA is called out as unverified.
Readiness is informational. Review publication uses its own verdict rules.

**Close to tray** (on by default, under Settings) turns the window's close
button into "hide": the app stays in the tray, and while notifications are
enabled it keeps polling so alerts keep coming. With notifications off, polling
pauses until the window is reopened (the same battery-friendly idle gate as
before). Click the tray icon to bring the dashboard back; **Quit PR Dashboard**
in its menu exits for real. Turn the preference off and the close button quits,
as before.

## Build & package

```bash
npm run typecheck    # tsc, both projects
npm test             # unit tests for the config/host logic
npm run build        # tsc (main) + vite (renderer) -> dist/
npm run package      # electron-builder: .dmg (mac) / .exe (win)
npm run package:dir  # unpacked app dir (fast, unsigned) for a quick check
```

## Releases & auto-update

Updates are delivered via **GitHub Releases** (public repo, so clients update
without a token). `electron-updater` checks on launch and every few hours, and
prompts **Restart now / Later** once an update is downloaded.

Both release scripts only **build** with electron-builder (`--publish never`,
which still emits the `latest*.yml` update feeds) and then upload artifacts to a
single release **by its ID**, resolved from the `/releases` list (which matches
draft releases). This is what keeps the macOS and Windows artifacts on the *same*
release with no duplicate drafts — don't pass `--publish` to electron-builder for
releases.

To cut a release:

1. Bump `version` in `package.json`, sync the lockfile
   (`npm install --package-lock-only`), commit, then tag and push `vX.Y.Z`.
2. **macOS** — on a Mac with a Developer ID Application certificate:

   ```bash
   UPLOAD_RELEASE=1 GH_TOKEN=<token with repo scope> \
   MAC_CERT_P12=~/secrets/Certificates-1.p12 MAC_CERT_PASSWORD=... \
   APPLE_API_KEY=~/secrets/AuthKey_XXXX.p8 \
   APPLE_API_KEY_ID=XXXX APPLE_API_ISSUER=<uuid> \
   npm run release:mac
   ```

   Builds, signs, notarizes, and uploads the `.dmg` + `.zip` + `latest-mac.yml`
   to a **draft** `vX.Y.Z` release (creating it if it doesn't exist yet).
3. **Windows** — on a Windows host (e.g. ts1-core-dev04) over SSH:

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\release-win.ps1 -Token <gh-token>
   ```

   Builds the NSIS installer and uploads the `.exe` + `latest.yml` to the same
   `vX.Y.Z` release. (Or use the **Release** GitHub Action for the Windows half.)
4. Review, then publish: `gh release edit vX.Y.Z --draft=false --latest`. Existing
   installs pick it up automatically.

> Steps 2 and 3 may run in any order. To run them in **parallel**, pre-create the
> release once first — **with real notes**, e.g.
> `gh release create vX.Y.Z --draft --title vX.Y.Z --generate-notes` (auto-changelog
> from commits/PRs since the last tag), or `--notes-file <file>` for hand-written
> notes. Never pass `--notes ""` — an empty draft stays empty unless someone
> remembers to edit it before publishing.

> First-time setup the maintainer does once: create the App Store Connect API key
> (Issuer ID + Key ID + `.p8`) and export the Developer ID Application `.p12`.
> New Windows builds are signed by **Alex Kravchuk** with a project self-signed
> certificate. Each release includes `PR-Dashboard.cer`,
> `Install-PR-Dashboard-Trust.ps1` and `WINDOWS-TRUST.md`. Download the script and
> certificate into the same folder, then right-click the script → Run with PowerShell.
> Follow the [Windows trust instructions](build/windows-signing/WINDOWS-TRUST.md)
> once per account to trust the certificate. The interactive installer also offers
> an unchecked **Trust this certificate for my Windows account** option on Finish;
> silent installs and app updates never install trust. SmartScreen warnings may still appear;
> older unsigned releases remain unsigned.

### Windows signing maintenance

The Release workflow uses repository secrets `WIN_CSC_LINK` (base64 PKCS#12/PFX)
and `WIN_CSC_KEY_PASSWORD`. The public certificate is committed at
`build/windows-signing/PR-Dashboard.cer`; never commit its private key or password.
Keep an encrypted backup of the PFX and its password in your secrets manager.
The workflow requires signing and verifies both the app and installer against the
committed certificate, including timestamps, before uploading any Windows assets.
It also checks that the updater retains publisher verification.

The certificate expires on 12 November 2031. To rotate it, replace both GitHub
secrets and the public certificate, update the fingerprint in `WINDOWS-TRUST.md` and `Install-PR-Dashboard-Trust.ps1`,
and test a Windows build. Keep the publisher name `Alex Kravchuk` consistent for
updater verification; users must trust the replacement certificate before updating.
The corporate-host `release-win.ps1` route does not configure these CI secrets and
is not the signed GitHub Actions release path.

## Structure

```
src/
  main/                 # Node / Electron main process
    main.ts             # window, lifecycle, IPC registration, CSP, updater wiring
    preload.ts          # contextBridge -> window.api (typed)
    poller.ts           # single poller -> webContents.send("snapshot"/"config-error")
    settings.ts         # read/write userData/settings.json
    ipc-validation.ts   # validate renderer-supplied IPC arguments
    updater.ts          # electron-updater (check / download / restart)
    tray.ts             # tray icon + menu (close-to-tray)
    cli-path.ts         # locate the gh binary across install layouts
    mock.ts             # PRD_MOCK fixture mode (dev-only, no network)
  shared/               # Node domain logic (renderer imports types only)
    github.ts           # GraphQL query + mapping
    state.ts            # seen-state (new-comment baseline)
    ignored.ts          # per-PR ignore state
    notifications.ts    # cheap notifications probe (poll cadence hint)
    config.ts           # gh token resolution + settings validation + gh status
    types.ts            # domain types + the window.api contract
  renderer/             # Vite + React + Tailwind v4
    index.html
    src/
      App.tsx           # dashboard + settings routing
      components/        # PrCard, CheckBadge, Buddy, Settings
      dev-mock.ts       # browser-only window.api stub for renderer-alone dev
      format.ts         # client-side formatting helpers
build/                  # icon.svg (master) + icon.png + mac entitlements (electron-builder resources)
scripts/                # dev launcher, mac release, icon generator
```

## Notes

- One request per host per refresh; multiple `repo:` qualifiers act as OR.
- Checks are deduplicated by name; on re-runs, the worst state wins.
- The first time a PR appears its state is recorded as a baseline, so you don't
  get a "forest" of NEW badges on first run.
- "New comments" is based on the comment count, not on `updatedAt` — pushing
  your own commit or changing labels does not flag a PR.

### Track new comments

The unread-comment channel can be switched off in **Settings → Track new
comments** (on by default), for reading comments in GitHub itself rather than
keeping a second unread state here. With it off:

- **opening a PR changes nothing on the dashboard.** The view is derived from
  live GitHub state rather than from a stored "last seen" snapshot, so what you
  see before the click is already the true state — not one that quietly corrects
  itself once you look. Nothing is recorded when you open a card;
- a new **push** is what brings a reviewed PR back to you, and it is measured
  against **your last review** rather than against the app's snapshot: a push you
  have already reviewed never lights the card up, and one that came after your
  review keeps it lit until you re-review. On a PR where you left only a plain
  "Comment" review there is no review timestamp to measure against, so it stays
  quiet;
- a comment count that moves on its own no longer pushes a snapshot to the UI
  (a real new comment still does — GitHub bumps the PR's timestamp, which the
  card shows);
- your own PR that is awaiting review and picks up a comment keeps the grey
  **waiting** accent instead of turning amber — nothing is being asked of you
  until a reviewer actually blocks it;
- approval-body feedback and required base updates (`mergeStateStatus: BEHIND`)
  on your own PR remain red. Process feedback and acknowledge the specific review
  with 👀 as the PR author; this does not clear any other blocker.
- 💬 **unresolved comments** and a comment awaiting your reply also stop
  colouring the card and counting towards "needs attention" — the setting mutes
  the ordinary comment signals that drive the accent and the "Need attention"
  filter, not just the unread one. The 💬 thread-count badge itself still
  renders (it's a count, not an attention flag), and they still send a
  notification (that channel is separate). The one exception is an **open
  review thread on your own PR**: it still turns the card red and counts
  towards "needs attention" regardless of this setting. Unlike the unread-count
  channel, this isn't about noise you can catch up on in GitHub — a thread the
  setting muted here is still an open thread on GitHub, and unlike "unaddressed
  comments" it doesn't require the thread's last comment to be someone else's,
  so it still catches a thread whose last comment happens to be your own (for
  example, one opened by a review posted under your own account).

While the setting is off the stored snapshot is kept current anyway — both the
comment count and the last push — so turning it back on starts from what is
there now instead of replaying everything that landed in the meantime. The flip
side is deliberate: activity that arrives while the setting is off is absorbed
silently and never announced later.
