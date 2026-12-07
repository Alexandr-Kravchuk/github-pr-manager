// The publish wrapper of the review sessions PR Dashboard launches — a PR
// card's Review, a group heading's Review all — while Settings authorize an
// automatic verdict. The session submits its review through the wrapper
// instead of a raw `gh api` call, which Claude Code's auto mode refuses; the
// launch allows the wrapper alone with one rule (`publishAllowRule`). The
// wrapper's checks are `agent/launch-publish.ts`.
//
// The wrapper sits at one stable path, so an allow rule the user adds once to
// Claude Code's settings (a Claude Desktop launch carries no permissions)
// keeps matching. Each launch writes it again (the temp folder gets cleaned,
// the app's exe moves with an update) and adds its PRs to `launches.json`:
// the wrapper posts to those PRs only, on their own host.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isUsableWrapperPath } from "../shared/agent-publish";
import type { PullRequest } from "../shared/types";
import { LAUNCHES_FILE, readLaunches, type LaunchedReview } from "./agent/launch-publish";

/** Launches older than this no longer let the wrapper post to their PR. */
export const LAUNCH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_LAUNCHES = 500;

/**
 * Folders the wrapper may live in, best first. The path must be plain
 * characters (`isUsableWrapperPath`: no space, so neither the allow rule nor
 * the command needs quoting), so the temp folder comes by its real name —
 * Windows hands out an 8.3 alias with a `~` in it — and the home folder is
 * the fallback.
 */
export function reviewPublishRoots(): string[] {
  let tmp = os.tmpdir();
  try {
    tmp = fs.realpathSync.native(tmp);
  } catch {
    // Keep the alias; isUsableWrapperPath decides.
  }
  return [path.join(tmp, "prd-review-publish"), path.join(os.homedir(), ".prd-dashboard", "review-publish")];
}

function wrapperIn(root: string): string {
  return path.join(root, "bin", "pr-review-publish.sh");
}

/** Where the wrapper goes: the first root whose path the allow rule can name, or null. */
export function reviewPublishWrapperPath(roots: readonly string[] = reviewPublishRoots()): string | null {
  for (const root of roots) if (isUsableWrapperPath(wrapperIn(root))) return wrapperIn(root);
  return null;
}

/** A path inside a shell script: forward slashes, single-quoted for sh. */
function shQuote(p: string): string {
  return `'${p.replace(/\\/g, "/").replace(/'/g, `'\\''`)}'`;
}

export function launchWrapperScript(execPath: string, script: string, dir: string): string {
  return [
    "#!/bin/sh",
    "# PR Dashboard — the publish wrapper of the review sessions it launches.",
    "# It posts one checked review to a PR PR Dashboard launched a review of.",
    `ELECTRON_RUN_AS_NODE=1 exec ${shQuote(execPath)} ${shQuote(script)} ${shQuote(dir)} "$@"`,
    "",
  ].join("\n");
}

/** The launches list with `prs` added (or refreshed), old ones dropped. */
export function withLaunches(
  current: readonly LaunchedReview[],
  prs: readonly Pick<PullRequest, "url" | "repo" | "number">[],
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
    const entry = { host, repo: pr.repo, number: pr.number, at: now };
    byKey.delete(key(entry));
    byKey.set(key(entry), entry);
  }
  return [...byKey.values()].slice(-MAX_LAUNCHES);
}

/**
 * Writes the wrapper and lets it post to `prs`; returns its path, or null
 * when no root is usable — the launch then goes out without it, and the
 * session posts as before.
 */
export function prepareReviewPublisher(
  deps: { execPath: string; script: string; roots?: readonly string[]; now?: () => number },
  prs: readonly Pick<PullRequest, "url" | "repo" | "number">[],
): string | null {
  for (const root of deps.roots ?? reviewPublishRoots()) {
    const wrapperPath = wrapperIn(root);
    if (!isUsableWrapperPath(wrapperPath)) continue;
    try {
      fs.mkdirSync(path.dirname(wrapperPath), { recursive: true });
      const launches = withLaunches(readLaunches(root), prs, (deps.now ?? Date.now)());
      const tmp = path.join(root, `${LAUNCHES_FILE}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(launches, null, 2));
      fs.renameSync(tmp, path.join(root, LAUNCHES_FILE));
      fs.writeFileSync(wrapperPath, launchWrapperScript(deps.execPath, deps.script, root), { mode: 0o755 });
      return wrapperPath;
    } catch {
      // Not writable — try the next root.
    }
  }
  return null;
}
