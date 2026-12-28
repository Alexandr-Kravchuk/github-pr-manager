import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  claudeDesktopUrl,
  consentedEvents,
  mayPublishReviews,
  publishesReviews,
  codexAppUrl,
  codexGroupReviewInstructions,
  normalizeRemote,
  claudeKindsFor,
  launchProgram,
  pickClaudeLaunch,
  publishAllowRule,
  type ClaudeLaunchKind,
  posixLaunchCommand,
  prRemoteKey,
  renderClaudePrompt,
  groupLaunchPrs,
  renderGroupPrompt,
  reviewConsentFor,
  type GroupLaunchAction,
} from "../shared/claude-launch";
import type {
  ClaudeGroupLaunchResult,
  ClaudeLaunchResult,
  ClaudeSettings,
  ClaudeTerminal,
  PullRequest,
  ReviewPublicationConsent,
} from "../shared/types";
import { GH_HELPER } from "./agent/clones";
import { hasCommand } from "./command-path";
import { safeGit, withNoHooks } from "./agent/drive";
import { runGitLong, type GitRunner } from "./agent/worktrees";
import { openTerminalWith } from "./terminal";
import { readInstalledPlugins, reviewPluginError, type InstalledPlugin } from "./agent/plugins";

/** Claude Code's installed plugins, for the review's minimum plugin version; tests inject a list. */
type PluginsReader = () => ReadonlyArray<Pick<InstalledPlugin, "name" | "version">>;

/** Writes the review publish wrapper, lets it post to `prs`, and returns its path — or null. */
export type ReviewPublisher = (prs: readonly PullRequest[], events: ReturnType<typeof consentedEvents>) => string | null;

/** Expands a leading `~` to the home directory. */
export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(1)) : p;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The remote URLs in a checkout's `.git/config`. Read from the file rather than
 * by spawning `git` once per folder; a linked worktree (`.git` is a file) has
 * none of its own and is skipped — its main checkout is found instead.
 */
export function readRemoteUrls(dir: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, ".git", "config"), "utf8");
  } catch {
    return [];
  }
  return parseRemoteUrls(text);
}

/** The `url` of every `[remote "…"]` section in a git config file's text. */
export function parseRemoteUrls(text: string): string[] {
  const urls: string[] = [];
  let inRemote = false;
  for (const line of text.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]/.exec(line);
    if (section) {
      inRemote = /^remote\s+"/.test(section[1].trim());
      continue;
    }
    const url = inRemote ? /^\s*url\s*=\s*(.+?)\s*$/.exec(line) : null;
    if (url) urls.push(url[1]);
  }
  return urls;
}

/**
 * Where people keep their clones, searched when no projects folder is set: a
 * fresh install should find a checkout in `~/source/repos` (Visual Studio's
 * default) or `~/src` as readily as in `~/Projects`, rather than report "no
 * checkout" for every PR until a folder is typed in.
 *
 * Under your home only, never a drive root's `C:\Projects`: any user of the
 * machine may create a folder there, and a "checkout" planted in it with the
 * PR's remote would become the folder the agent runs git in — its
 * `.git/config` theirs — and the one a Claude session opens. A folder you set
 * in Settings is your choice and is searched as it is.
 */
const USUAL_HOME_ROOTS = ["Projects", "source/repos", "src", "code", "git", "repos", "dev", "Developer", "workspace", "GitHub", "Documents/GitHub"];

/**
 * The folders whose subfolders are matched to a PR: the projects folder when
 * one is set — your choice, searched alone — else the usual places under your
 * home, in order, each once (Windows and macOS file names ignore case).
 */
export function checkoutRoots(projectsRoot: string, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string[] {
  if (projectsRoot.trim()) return [expandHome(projectsRoot.trim())];
  // Never a relative folder: with no home known, `join` would make one, read against the app's cwd.
  if (!home) return [];
  const p = platform === "win32" ? path.win32 : path.posix;
  const all = USUAL_HOME_ROOTS.map((r) => p.join(home, ...r.split("/")));
  const seen = new Set<string>();
  return all.filter((r) => {
    const k = platform === "linux" ? r : r.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Where a missing checkout was looked for, in words for an error. */
export function checkoutRootsText(projectsRoot: string): string {
  return projectsRoot.trim() ? projectsRoot.trim() : "~/Projects or the usual folders in your home (~/source/repos, ~/src, ~/code, ~/git…)";
}

/**
 * The PR's local checkout: the explicit `repoPaths` entry when set, else the
 * first subfolder of the projects folder (or, with none set, of the usual
 * folders — `checkoutRoots`) whose git remote is the PR's repository on the
 * PR's host. Null when neither finds one.
 */
export function findCheckout(
  pr: Pick<PullRequest, "url" | "repo">,
  settings: Pick<ClaudeSettings, "projectsRoot" | "repoPaths">,
): string | null {
  const explicit = settings.repoPaths[pr.repo];
  if (explicit) {
    const dir = expandHome(explicit);
    return isDir(dir) ? dir : null;
  }
  const key = prRemoteKey(pr);
  if (!key) return null;
  for (const root of checkoutRoots(settings.projectsRoot)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      if (readRemoteUrls(dir).some((u) => normalizeRemote(u) === key)) return dir;
    }
  }
  return null;
}

/**
 * Where a PR's repository is cloned when you have no checkout of it: the
 * folder Settings › Claude names for that repository, else
 * `<projects root>/<name>` (`~/Projects/<name>` with none set) — places
 * `findCheckout` looks, so the next launch finds it by its remote; the folder
 * `cloneCommand` names. Null for a URL that isn't https, a repository name
 * that isn't a plain `owner/name`, or a folder that is already there and not
 * empty (not a checkout of this repository, or `findCheckout` had found it).
 */
export function cloneTarget(
  pr: Pick<PullRequest, "url" | "repo">,
  settings: Pick<ClaudeSettings, "projectsRoot" | "repoPaths">,
): { url: string; dir: string } | null {
  let host: string;
  try {
    const u = new URL(pr.url);
    if (u.protocol !== "https:") return null;
    host = u.host;
  } catch {
    return null;
  }
  const plain = (s: string | undefined): s is string => !!s && /^[\w.-]+$/.test(s) && s !== "." && s !== "..";
  const [owner, name, ...rest] = pr.repo.split("/");
  if (!host || !plain(owner) || !plain(name) || rest.length > 0) return null;
  const explicit = settings.repoPaths[pr.repo]?.trim();
  const dir = explicit ? expandHome(explicit) : path.join(expandHome(settings.projectsRoot.trim() || "~/Projects"), name);
  if (!path.isAbsolute(dir)) return null;
  try {
    if (fs.readdirSync(dir).length > 0) return null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  return { url: `https://${host}/${owner}/${name}.git`, dir };
}

/**
 * The `git clone` of `url` into `dir`: no hook runs on the way (`safeGit`),
 * and it signs in through gh for this one command, like the agent's own
 * clones — no credential manager opens a window behind the app. The checkout
 * keeps your git config as it is.
 */
export function userCloneArgs(url: string, dir: string, hooksDir: string): string[] {
  return [...safeGit(hooksDir), "-c", "credential.helper=", "-c", `credential.helper=${GH_HELPER}`, "clone", "--", url, dir];
}

const cloning = new Map<string, Promise<void>>();

/**
 * Clones the PR's repository where `cloneTarget` says. A clone cut short
 * leaves nothing behind in the folder, and two launches on one repository
 * share one clone.
 */
export function cloneForLaunch(target: { url: string; dir: string }, git: GitRunner = runGitLong): Promise<void> {
  const pending = cloning.get(target.dir);
  if (pending) return pending;
  const job = (async () => {
    const existed = fs.existsSync(target.dir);
    const parent = path.dirname(target.dir);
    fs.mkdirSync(parent, { recursive: true });
    try {
      await withNoHooks((hooksDir) => git(userCloneArgs(target.url, target.dir, hooksDir), parent));
    } catch (e) {
      if (!existed) fs.rmSync(target.dir, { recursive: true, force: true });
      else for (const entry of fs.readdirSync(target.dir)) fs.rmSync(path.join(target.dir, entry), { recursive: true, force: true });
      throw e;
    }
  })().finally(() => cloning.delete(target.dir));
  cloning.set(target.dir, job);
  return job;
}

/** Opens a new terminal window in `dir` running `<program> <prompt>`. */
async function openTerminal(
  dir: string,
  prompt: string,
  terminal: Exclude<ClaudeTerminal, "desktop">,
  program: "claude" | "codex" = "claude",
  brief = false,
  allowRule: string | null = null,
): Promise<void> {
  // cmd.exe has no quoting that survives every character, so the prompt must
  // not carry one that would end the argument early.
  if (process.platform === "win32" && /["%^&|<>]/.test(prompt)) {
    throw new Error(`The prompt contains a character Windows can't pass to ${program}: ${prompt}`);
  }
  await openTerminalWith(
    {
      posix: posixLaunchCommand(dir, prompt, program, brief, allowRule),
      windows: [
        "/D",
        `"${dir}"`,
        "cmd",
        "/k",
        program,
        ...(program === "claude" && brief ? ["--brief"] : []),
        // A plain path (`isUsableWrapperPath`): nothing in it cmd.exe would read.
        // One `=` token, or the variadic option takes the prompt as a second rule.
        ...(program === "claude" && allowRule ? [`--allowedTools="${allowRule}"`] : []),
        `"${prompt}"`,
      ],
    },
    { terminal, unsupported: `Starting a ${program === "codex" ? "Codex" : "Claude"} session is supported on macOS and Windows only.` },
  );
}

/** Claude Desktop's link that imports and opens an existing CLI session. */
export function claudeDesktopResumeUrl(sessionId: string): string {
  return `claude://resume?session=${encodeURIComponent(sessionId)}`;
}

/**
 * Opens a terminal in `dir` continuing an existing Claude Code session —
 * `claude --resume <id>` — for the PR agent's "Continue in session" and "Take
 * over". With Claude Desktop chosen it opens `claude://resume?session=<id>`
 * instead: Desktop imports the CLI session by its id (`importCliSession`,
 * checked in Desktop 1.39161) and asks once before it runs it.
 * `sessionId` is a UUID the agent minted, so it needs no quoting beyond the
 * POSIX helper's.
 */
export async function resumeClaudeSession(
  dir: string,
  sessionId: string,
  terminal: ClaudeTerminal,
  openUrl: (url: string) => Promise<void>,
): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) throw new Error("Not a session id.");
  if (terminal === "desktop") {
    await openUrl(claudeDesktopResumeUrl(sessionId));
    return;
  }
  const term = terminal;
  await openTerminalWith(
    {
      posix: posixLaunchCommand(dir, "").replace(/ ''$/, ` --resume ${sessionId}`),
      windows: ["/D", `"${dir}"`, "cmd", "/k", "claude", "--resume", sessionId],
    },
    { terminal: term, unsupported: "Opening a Claude session is supported on macOS and Windows only." },
  );
}

/**
 * Starts `claude <prompt>` (or `codex`) in `dir` where Settings say: the desktop
 * app (Claude Desktop, or the Codex app) through `openUrl`, else a terminal. `inTerminal` overrides a Claude Desktop setting
 * with the default terminal (iTerm2 when installed, else Terminal; cmd on
 * Windows). Returns the error to show, or null once started.
 */
async function startSession(
  dir: string,
  prompt: string,
  settings: ClaudeSettings,
  openUrl: (url: string) => Promise<void>,
  inTerminal = false,
  program: "claude" | "codex" = "claude",
  brief = false,
  allowRule: string | null = null,
): Promise<string | null> {
  // Claude Desktop's link carries no permissions: there the user's own
  // settings hold the publish wrapper's allow rule (Settings › Claude shows it).
  if (settings.terminal === "desktop" && !inTerminal) {
    const app = program === "codex" ? "the Codex app" : "Claude Desktop";
    try {
      await openUrl(program === "codex" ? codexAppUrl(dir, prompt) : claudeDesktopUrl(dir, prompt));
    } catch (e) {
      return `Could not open ${app} (is it installed?): ${(e as Error).message}`;
    }
    return null;
  }
  try {
    await openTerminal(dir, prompt, settings.terminal === "desktop" ? "auto" : settings.terminal, program, brief, allowRule);
  } catch (e) {
    return `Could not open a terminal: ${(e as Error).message}`;
  }
  return null;
}

/**
 * Picks the prompt for the PR's state, finds its checkout and opens the
 * terminal — or Claude Desktop, through `openUrl` (Electron's
 * `shell.openExternal`, injected so this module stays Electron-free).
 */
export async function launchClaude(
  pr: PullRequest,
  settings: ClaudeSettings,
  opts: {
    trackComments: boolean;
    openUrl: (url: string) => Promise<void>;
    /** Picked from the button's menu; without it the PR's state picks. */
    kind?: ClaudeLaunchKind;
    /** "… in terminal" from the menu: a terminal although Settings pick Claude Desktop. */
    inTerminal?: boolean;
    /** Your yes to clone the repository first when it has no checkout (the refusal's `clone`). */
    clone?: boolean;
    /** git for the clone; tests inject one. */
    git?: GitRunner;
    /** Writes the review publish wrapper and lets it post these events to these PRs; returns its path, or null (`main/review-publish.ts`). */
    publisher?: ReviewPublisher;
    /** Whether a command is on PATH; tests inject one. */
    hasCommand?: (name: string) => boolean;
    /** The installed plugins (`reviewPluginError`); tests inject a list. */
    plugins?: PluginsReader;
  },
): Promise<ClaudeLaunchResult> {
  if (!settings.enabled) return { ok: false, error: "Claude integration is off — turn it on in Settings." };
  if (opts.kind && !claudeKindsFor(pr).includes(opts.kind)) {
    return { ok: false, error: "Only the PR's author can close it." };
  }
  // visual-explainer draws through the Codex CLI; without it the session
  // would explain the PR and then stop at the picture.
  if (opts.kind === "explainVisual" && !(opts.hasCommand ?? hasCommand)("codex")) {
    return { ok: false, error: "Explain visually draws through the Codex CLI, which is not installed: npm i -g @openai/codex, then codex login." };
  }
  let dir = findCheckout(pr, settings);
  if (!dir) {
    const target = cloneTarget(pr, settings);
    if (!target || !opts.clone) {
      const where = settings.repoPaths[pr.repo]
        ? `the folder set for it in Settings (${settings.repoPaths[pr.repo]}) does not exist`
        : `no checkout of it was found in ${checkoutRootsText(settings.projectsRoot)}`;
      return {
        ok: false,
        error: `${pr.repo}: ${where}. Set its folder in Settings → Claude.`,
        ...(target ? { clone: { repo: pr.repo, dir: target.dir } } : {}),
      };
    }
    try {
      await cloneForLaunch(target, opts.git);
    } catch (e) {
      return { ok: false, error: `Could not clone ${pr.repo} into ${target.dir}: ${(e as Error).message}` };
    }
    dir = target.dir;
  }
  const kind = opts.kind ?? pickClaudeLaunch(pr, opts);
  // The verdict is the review skill's own (ENG-110648): an older plugin would end a re-review with no verdict.
  if (kind === "review") {
    const tooOld = reviewPluginError((opts.plugins ?? readInstalledPlugins)());
    if (tooOld) return { ok: false, error: tooOld };
  }
  const consent = reviewConsentFor([pr], settings);
  // The wrapper also carries the confirm entry point for an event the user picks, so it is
  // written whenever the PR may get a review; the allow rule only while a switch posts unasked.
  const wrapper = kind === "review" && mayPublishReviews([pr]) ? (opts.publisher?.([pr], consentedEvents(consent)) ?? null) : null;
  const prompt = renderClaudePrompt(settings.prompts, kind, pr, consent, wrapper);
  const error = await startSession(
    dir,
    prompt,
    settings,
    opts.openUrl,
    opts.inTerminal,
    launchProgram(kind),
    true,
    wrapper && publishesReviews(consent) ? publishAllowRule(wrapper) : null,
  );
  return error ? { ok: false, error } : { ok: true, kind, dir };
}

/**
 * The folder an overview of `prs` runs in: a checkout of the repository most
 * of them belong to (the first one listed on a tie), or of the next one when
 * that one has no checkout. The session reads every PR through `gh` anyway;
 * the folder only gives it the code most of them change.
 */
export function overviewCheckout(
  prs: readonly Pick<PullRequest, "url" | "repo">[],
  settings: Pick<ClaudeSettings, "projectsRoot" | "repoPaths">,
  find: typeof findCheckout = findCheckout,
): string | null {
  const byRepo = new Map<string, { pr: Pick<PullRequest, "url" | "repo">; count: number }>();
  for (const pr of prs) {
    const key = prRemoteKey(pr) ?? pr.repo;
    const entry = byRepo.get(key);
    if (entry) entry.count += 1;
    else byRepo.set(key, { pr, count: 1 });
  }
  // A stable sort keeps first-listed order among equal counts.
  for (const { pr } of [...byRepo.values()].sort((a, b) => b.count - a.count)) {
    const dir = find(pr, settings);
    if (dir) return dir;
  }
  return null;
}

// Electron caps external URLs at 2,081 characters on Windows. Keep the
// assignment and coordinator beside each other outside the draft.
const MAX_EXTERNAL_URL_LENGTH = 2081;

async function openCodexGroup(
  dir: string,
  key: string,
  prs: readonly PullRequest[],
  checkouts: readonly (string | null)[],
  consent: ReviewPublicationConsent,
  { openUrl, promptDirectory = os.tmpdir() }: { openUrl: (url: string) => Promise<void>; promptDirectory?: string },
): Promise<string | null> {
  let runDirectory: string | undefined;
  try {
    runDirectory = await fs.promises.mkdtemp(path.join(promptDirectory, "prd-codex-review-"));
    const assignmentFile = path.join(runDirectory, "assignment.json");
    const coordinator = path.join(runDirectory, "coordinate.cjs");
    const prompt = [
      `Coordinate the review of all ${prs.length} PRs for ${key}. The parent session only delegates, waits, and summarizes.`,
      `Assignment JSON: ${JSON.stringify(assignmentFile)}`,
      `Coordinator script: ${JSON.stringify(coordinator)}`,
      `Run the script with Node and arguments dispatch 1 through dispatch ${prs.length}, one index per call. Launch one subagent per PR with fork_turns="none" within the concurrency limit. Use each returned message unchanged and work from its checkout when present.`,
      "Wait for every subagent. Save their result objects as an array in results.json beside the script. Run the script with Node and argument reconcile. Summarize every returned SHA, finding, verdict, strict verdict, and review link or chat-only reason. Then ask the user each PR's openQuestions, one PR at a time; once a PR's answers are in, post the one review event the user picked for it, bound to its returned SHA with commit_id after checking that SHA is still the head, and only after the user's explicit answer. If validation fails, recover missing or invalid details from the assigned reviewers. Report the batch as incomplete if any result still fails validation.",
    ].join("\n");
    const url = codexAppUrl(dir, prompt);
    if (url.length > MAX_EXTERNAL_URL_LENGTH) {
      await fs.promises.rmdir(runDirectory);
      return "The checkout path is too long to open this group in Codex.";
    }
    const assignment = JSON.stringify({
      reviewInstructions: codexGroupReviewInstructions(consent),
      prs: prs.map(({ url }, index) => ({ url, checkout: checkouts[index] })),
    });
    const script = await fs.promises.readFile(path.join(__dirname, "codex-review-coordinator.js"));
    await fs.promises.writeFile(coordinator, script, { flag: "wx", mode: 0o600 });
    await fs.promises.writeFile(assignmentFile, assignment, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await openUrl(url);
    return null;
  } catch (e) {
    if (runDirectory) {
      for (const file of ["coordinate.cjs", "assignment.json"]) {
        await fs.promises.unlink(path.join(runDirectory, file)).catch(() => {});
      }
      await fs.promises.rmdir(runDirectory).catch(() => {});
    }
    return `Could not open the Codex app (is it installed?): ${(e as Error).message}`;
  }
}

/**
 * A group heading's launch, in the folder `overviewCheckout` picks: "Explain
 * all" or "Review all". The PRs are picked again here by `groupLaunchPrs` from
 * main's own copies, so "Review all" can never be handed your own PR or one
 * nobody asked you to review, whatever the renderer sent; it also needs
 * Claude Desktop, the only place a session can start nested sessions.
 */
export async function launchGroup(
  kind: GroupLaunchAction,
  key: string,
  candidates: readonly PullRequest[],
  settings: ClaudeSettings,
  opts: { openUrl: (url: string) => Promise<void>; promptDirectory?: string; publisher?: ReviewPublisher; plugins?: PluginsReader; agentReviewed?: (pr: PullRequest) => boolean },
): Promise<ClaudeGroupLaunchResult> {
  if (!settings.enabled) return { ok: false, error: "Claude integration is off — turn it on in Settings." };
  if (kind === "review") {
    const tooOld = reviewPluginError((opts.plugins ?? readInstalledPlugins)());
    if (tooOld) return { ok: false, error: tooOld };
  }
  if (kind === "review" && settings.terminal !== "desktop") {
    return {
      ok: false,
      error: "Review all starts nested sessions, which only Claude Desktop can do. Choose Claude Desktop in Settings → Claude.",
    };
  }
  const prs = groupLaunchPrs(kind, key, candidates, opts.agentReviewed);
  if (!prs) {
    return {
      ok: false,
      error:
        kind === "explain"
          ? "Fewer than two of these PRs are still open on the dashboard."
          : kind === "review"
            ? "None of these PRs waits for your review any more, or the agent has already reviewed them."
            : "None of these PRs waits for your review any more.",
    };
  }
  // One projects-root scan per repository, since each scan reads every
  // subfolder's .git/config on the main process.
  const checkouts = new Map<string, string | null>();
  const find: typeof findCheckout = (pr, s) => {
    const repoKey = prRemoteKey(pr) ?? pr.repo;
    if (!checkouts.has(repoKey)) checkouts.set(repoKey, findCheckout(pr, s));
    return checkouts.get(repoKey) ?? null;
  };
  const dir = overviewCheckout(prs, settings, find);
  if (!dir) {
    const repos = [...new Set(prs.map((p) => p.repo))].join(", ");
    return {
      ok: false,
      error: `No checkout of ${repos} was found in ${checkoutRootsText(settings.projectsRoot)}. Set its folder in Settings → Claude.`,
    };
  }
  if (kind === "codexReview") {
    const folders = prs.map((pr) => find(pr, settings));
    const error = await openCodexGroup(dir, key, prs, folders, reviewConsentFor(prs, settings), opts);
    return error ? { ok: false, error } : { ok: true, count: prs.length, dir };
  }
  // A review runs in its own PR's checkout when that is not the parent's
  // folder; with no checkout found it stays in the parent's.
  const folders =
    kind === "review"
      ? prs.map((pr) => {
          const own = find(pr, settings);
          return own && own !== dir ? own : null;
        })
      : [];
  // `groupLaunchPrs` already leaves drafts and your own PRs out of a review;
  // the permission is still decided here, by the same rule as a single launch.
  const consent = reviewConsentFor(prs, settings);
  // Review all runs in Claude Desktop only, so the nested sessions take the
  // wrapper's allow rule from the user's settings.
  const wrapper = kind === "review" && mayPublishReviews(prs) ? (opts.publisher?.(prs, consentedEvents(consent)) ?? null) : null;
  const prompt = renderGroupPrompt(settings.prompts, kind, key, prs, folders, consent, wrapper);
  const error = await startSession(dir, prompt, settings, opts.openUrl);
  return error ? { ok: false, error } : { ok: true, count: prs.length, dir };
}
