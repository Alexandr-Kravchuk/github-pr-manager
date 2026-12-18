// The publish wrapper of the review sessions PR Dashboard launches — a PR
// card's Review, a group heading's Review all — while Settings authorize an
// automatic verdict. The session submits its review through the wrapper
// instead of a raw `gh api` call, which Claude Code's auto mode refuses; the
// launch allows the wrapper alone with one rule (`publishAllowRule`). The
// wrapper's checks are `agent/launch-publish.ts`.
//
// The wrapper sits at one stable path, so the allow rule in Claude Code's
// settings (a Claude Desktop launch carries no permissions; the app writes it,
// `claude-allow-rule.ts`) keeps matching. Each launch writes it again (the app's exe moves with an
// update) and adds its PRs to `launches.json`, with the events the launch's
// switches allowed: the wrapper posts to those PRs only, on their own host,
// for a day.
//
// That path is allow-listed for good, so it lives in a folder of the user's
// own: the home folder first, the temp folder (per user on Windows and macOS)
// only when the home path can't be named by a rule. Folders are made 0700 and
// both files are written to a fresh file (`wx`, so never through a link
// planted under that name) and renamed into place.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isUsableWrapperPath, type ReviewEvent } from "../shared/agent-publish";
import type { PullRequest } from "../shared/types";
import { confirmWrapperPath } from "../shared/claude-launch";
import { LAUNCH_TTL_MS, LAUNCHES_FILE, readLaunches, type LaunchedReview, type PublishMode } from "./agent/launch-publish";

const MAX_LAUNCHES = 500;

/**
 * Folders the wrapper may live in, best first. The path must be plain
 * characters (`isUsableWrapperPath`: no space, so neither the allow rule nor
 * the command needs quoting); the temp folder comes by its real name, since
 * Windows hands out an 8.3 alias with a `~` in it.
 */
export function reviewPublishRoots(): string[] {
  let tmp = os.tmpdir();
  try {
    tmp = fs.realpathSync.native(tmp);
  } catch {
    // Keep the alias; isUsableWrapperPath decides.
  }
  return [path.join(os.homedir(), ".prd-dashboard", "review-publish"), path.join(tmp, "prd-review-publish")];
}

function wrapperIn(root: string): string {
  return path.join(root, "bin", "pr-review-publish.sh");
}

/**
 * A folder of the wrapper's: a real folder, not a link, and — where the OS
 * has owners and modes — the user's own and writable by no one else, so
 * nobody but the user can put a script under the allow-listed name.
 */
function ownFolder(dir: string): boolean {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid() && (st.mode & 0o022) === 0;
}

function present(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether only the user can create `dir`: its nearest folder that exists is
 * the user's own and writable by no one else. A shared folder such as
 * Linux's `/tmp` is not, so a name there could be taken by someone else
 * before the first launch makes it.
 */
function onlyUserCanCreate(dir: string): boolean {
  let at = dir;
  while (!present(at)) {
    const up = path.dirname(at);
    if (up === at) return false;
    at = up;
  }
  return ownFolder(at);
}

/**
 * Whether `root/bin` is the user's own and writable. With `create` it makes
 * the folders first (0700 where new); without, it changes nothing on disk and
 * counts a folder not made yet as usable only when nobody else could make it
 * first, since the first launch makes it.
 */
function usableRoot(root: string, create: boolean): boolean {
  if (!isUsableWrapperPath(wrapperIn(root))) return false;
  const bin = path.join(root, "bin");
  try {
    if (create) fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
    else if (!present(bin)) return onlyUserCanCreate(root);
    fs.accessSync(bin, fs.constants.W_OK);
    return ownFolder(root) && ownFolder(bin);
  } catch {
    return false;
  }
}

/**
 * Where the wrapper goes: the first root it can be written to and named in a
 * rule, or null. Settings shows the rule for this path, and a launch writes
 * the wrapper here, so the two never name different files. A lookup only:
 * it creates nothing.
 */
export function reviewPublishWrapperPath(roots: readonly string[] = reviewPublishRoots()): string | null {
  for (const root of roots) if (usableRoot(root, false)) return wrapperIn(root);
  return null;
}

/** A path inside a shell script: forward slashes, single-quoted for sh. */
function shQuote(p: string): string {
  return `'${p.replace(/\\/g, "/").replace(/'/g, `'\\''`)}'`;
}

export function launchWrapperScript(execPath: string, script: string, dir: string, settingsPath: string, mode: PublishMode = "auto"): string {
  return [
    "#!/bin/sh",
    "# PR Dashboard — the publish wrapper of the review sessions it launches.",
    mode === "auto"
      ? "# It posts one checked review to a PR PR Dashboard launched a review of, with an event its switches allow."
      : "# It posts one checked review with the event the user picked; no allow rule matches it, so Claude Code asks first.",
    `ELECTRON_RUN_AS_NODE=1 exec ${shQuote(execPath)} ${shQuote(script)} ${shQuote(dir)} ${shQuote(settingsPath)} ${mode} "$@"`,
    "",
  ].join("\n");
}

/** The launches list with `prs` added (or refreshed, with these events), expired ones dropped. */
export function withLaunches(
  current: readonly LaunchedReview[],
  prs: readonly Pick<PullRequest, "url" | "repo" | "number">[],
  events: readonly ReviewEvent[],
  now: number,
): LaunchedReview[] {
  const key = (l: Pick<LaunchedReview, "host" | "repo" | "number">) => `${l.host}|${l.repo.toLowerCase()}|${l.number}`;
  const byKey = new Map(current.filter((l) => now - l.at < LAUNCH_TTL_MS).map((l) => [key(l), l]));
  for (const pr of prs) {
    let host: string;
    try {
      host = new URL(pr.url).host.toLowerCase();
    } catch {
      continue;
    }
    const entry: LaunchedReview = { host, repo: pr.repo, number: pr.number, at: now, events: [...events] };
    byKey.delete(key(entry));
    byKey.set(key(entry), entry);
  }
  return [...byKey.values()].slice(-MAX_LAUNCHES);
}

/** Writes `text` to `file` through a fresh file renamed over it, never through what is at `file` now. */
function writeFresh(file: string, text: string, mode: number): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode, flag: "wx" });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Writes the wrapper and lets it post `events` to `prs`; returns its path, or
 * null when no root is usable — the launch then goes out without it, and the
 * session posts as before.
 */
export function prepareReviewPublisher(
  deps: { execPath: string; script: string; settingsPath: string; roots?: readonly string[]; now?: () => number },
  prs: readonly Pick<PullRequest, "url" | "repo" | "number">[],
  events: readonly ReviewEvent[],
): string | null {
  for (const root of deps.roots ?? reviewPublishRoots()) {
    if (!usableRoot(root, true)) continue;
    const wrapperPath = wrapperIn(root);
    try {
      const launches = withLaunches(readLaunches(root), prs, events, (deps.now ?? Date.now)());
      writeFresh(path.join(root, LAUNCHES_FILE), JSON.stringify(launches, null, 2), 0o600);
      writeFresh(wrapperPath, launchWrapperScript(deps.execPath, deps.script, root, deps.settingsPath), 0o700);
      writeFresh(confirmWrapperPath(wrapperPath), launchWrapperScript(deps.execPath, deps.script, root, deps.settingsPath, "confirmed"), 0o700);
      return wrapperPath;
    } catch {
      // Not writable after all — try the next root.
    }
  }
  return null;
}
