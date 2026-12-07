// The publish wrapper of the review sessions a PR card or a group heading
// launches (`main/review-publish.ts` writes the wrapper script that starts
// this): `<electron or node> launch-publish.js <dir> review <owner/repo>
// <number> <review.json>`.
//
// Claude Code's auto mode refuses a raw `gh api -X POST …/reviews` with no
// reason, and no allow rule can pin a `gh api` call down. One allow rule for
// this wrapper's absolute path can, because the wrapper admits exactly one
// write: a review — bound to a commit with `commit_id`, with an event the
// publication switches of that launch allowed — on a PR PR Dashboard launched
// a review of in the last day, checked with the PR agent's own parser
// (`parseReview`), rebuilt from its allowed fields and posted with `gh api` to
// that PR's host. The switches are read again from settings.json at each
// call, so one turned off since the launch takes effect at once; a file that
// can't be read allows nothing. Anything else prints PUBLISH-REJECTED and exits 2 without
// calling gh. gh's own output and exit status pass through, so the session
// sees the created review or the error.
//
// Unlike the PR agent's `capture.ts`, it really posts: a launched session is
// the user's own, and the publication rules in its prompt decide what it may
// post within what the switches allow. It lives in `agent/` because that
// folder is unpacked from the asar.
//
// Run with ELECTRON_RUN_AS_NODE=1, like the guard hook; no Electron imports:
// `launch-publish.js <dir> <settings.json> review …`.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parsePublishCall, parseReview, PLAN_FILE_MAX_BYTES, reviewPayload, type ReviewEvent } from "../../shared/agent-publish";
import { consentedEvents } from "../../shared/claude-launch";
import { validateClaude } from "../../shared/config";
import { nativePath } from "./capture";

/** One PR a review was launched for: the wrapper posts to it alone, on its host. */
export interface LaunchedReview {
  host: string;
  repo: string;
  number: number;
  /** When it was launched (ms): past `LAUNCH_TTL_MS` the entry lets nothing through. */
  at: number;
  /** The events the launch's publication switches allowed (`reviewConsentFor`); any other is refused. */
  events: ReviewEvent[];
}

/** A launched session's review is done within hours; past a day the entry lets nothing through. */
export const LAUNCH_TTL_MS = 24 * 60 * 60 * 1000;

export const LAUNCHES_FILE = "launches.json";

export const LAUNCH_PUBLISH_USAGE = "usage: pr-review-publish.sh review <owner/repo> <number> <absolute path of the review JSON>";

const EVENTS: readonly ReviewEvent[] = ["APPROVE", "REQUEST_CHANGES", "COMMENT"];

export function readLaunches(dir: string): LaunchedReview[] {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, LAUNCHES_FILE), "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (e): e is LaunchedReview =>
        typeof e === "object" && e !== null &&
        typeof e.host === "string" && /^[a-z0-9.-]+(:\d+)?$/.test(e.host) &&
        typeof e.repo === "string" && typeof e.number === "number" && typeof e.at === "number" &&
        Array.isArray(e.events) && e.events.every((v: unknown) => EVENTS.includes(v as ReviewEvent)),
    );
  } catch {
    return [];
  }
}

/**
 * The events the publication switches allow now, read from settings.json the
 * way the app reads them (`validateClaude`); nothing when it can't be read.
 */
export function currentEvents(settingsText: string | null): ReviewEvent[] {
  if (settingsText === null) return [];
  try {
    const raw: unknown = JSON.parse(settingsText);
    return consentedEvents(validateClaude(typeof raw === "object" && raw !== null ? (raw as { claude?: unknown }).claude : undefined));
  } catch {
    return [];
  }
}

/** The `gh api` call one checked review becomes, or why it is refused. */
export function launchPublishCall(
  launches: readonly LaunchedReview[],
  args: readonly string[],
  opts: { now?: number; platform?: NodeJS.Platform; current: readonly ReviewEvent[] },
): { gh: string[]; input: string } | { error: string } {
  if (args[0] !== "review") return { error: LAUNCH_PUBLISH_USAGE };
  const parsed = parsePublishCall(args);
  if (!parsed.ok) return { error: parsed.error };
  const call = parsed.value;
  if (call.sub !== "review") return { error: LAUNCH_PUBLISH_USAGE };
  const now = opts.now ?? Date.now();
  const mine = launches.filter(
    (l) => l.repo.toLowerCase() === call.repo.toLowerCase() && l.number === call.number && now - l.at < LAUNCH_TTL_MS,
  );
  const hosts = [...new Set(mine.map((l) => l.host))];
  if (hosts.length === 0) return { error: `PR Dashboard launched no review of ${call.repo}#${call.number} in the last day` };
  if (hosts.length > 1) return { error: `${call.repo}#${call.number} was launched on several hosts (${hosts.join(", ")}); post it from GitHub` };
  // The latest launch's switches decide: one launched after a switch was turned off allows less.
  const allowed = mine.reduce((a, b) => (b.at >= a.at ? b : a)).events;
  const file = nativePath(call.file, opts.platform);
  if (!path.isAbsolute(file)) return { error: `give the review file's absolute path, got: ${call.file}` };
  let text: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { error: `no such file: ${call.file}` };
    if (st.size > PLAN_FILE_MAX_BYTES) return { error: `${call.file} is larger than ${PLAN_FILE_MAX_BYTES} bytes` };
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { error: `no such file: ${call.file}` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { error: `${call.file} is not JSON: ${(e as Error).message}` };
  }
  const review = parseReview(json);
  if (!review.ok) return { error: review.error };
  if (!review.value.commitId) return { error: "a review needs commit_id: the head SHA you reviewed and verified as current" };
  if (!allowed.includes(review.value.event)) {
    return {
      error:
        `PR Dashboard Settings do not authorize ${review.value.event} for this launch` +
        (allowed.length ? ` (allowed: ${allowed.join(", ")})` : "") +
        "; report the verdict in chat",
    };
  }
  if (!opts.current.includes(review.value.event)) {
    return { error: `PR Dashboard Settings no longer authorize ${review.value.event}; report the verdict in chat` };
  }
  const host = hosts[0];
  return {
    gh: ["api", `repos/${call.repo}/pulls/${call.number}/reviews`, "--method", "POST", "--input", "-", ...(host === "github.com" ? [] : ["--hostname", host])],
    input: JSON.stringify(reviewPayload(review.value)),
  };
}

/** How the wrapper starts gh: `spawnSync`'s shape, injectable for tests. */
export type GhSpawn = (
  cmd: string,
  args: string[],
  opts: { cwd: string; input: string; env: NodeJS.ProcessEnv },
) => { status: number | null; error?: Error };

const spawnGh: GhSpawn = (cmd, args, opts) =>
  spawnSync(cmd, args, { ...opts, stdio: ["pipe", "inherit", "inherit"], windowsHide: true });

/**
 * One wrapper call: `args` is `<dir> <settings.json> review …`; returns the
 * exit status. gh starts in `dir`, the wrapper's own folder, never in the
 * session's folder: Windows looks for a bare command in the working folder
 * before PATH, and the session's folder is the PR's checkout, so a `gh.exe`
 * committed there would otherwise run with the user's token.
 */
export function runLaunchPublish(
  args: readonly string[],
  deps: { spawn?: GhSpawn; stderr?: (line: string) => void; env?: NodeJS.ProcessEnv } = {},
): number {
  const stderr = deps.stderr ?? ((line: string) => void process.stderr.write(line));
  const dir = args[0] ?? "";
  if (!path.isAbsolute(dir)) {
    stderr(`PUBLISH-REJECTED: the wrapper's folder must be an absolute path, got: ${dir}\n`);
    return 2;
  }
  let settings: string | null = null;
  try {
    settings = fs.readFileSync(args[1] ?? "", "utf8");
  } catch {
    // Unreadable: currentEvents allows nothing.
  }
  const call = launchPublishCall(readLaunches(dir), args.slice(2), { current: currentEvents(settings) });
  if ("error" in call) {
    stderr(`PUBLISH-REJECTED: ${call.error}\n`);
    return 2;
  }
  const r = (deps.spawn ?? spawnGh)("gh", call.gh, {
    cwd: dir,
    input: call.input,
    env: { ...(deps.env ?? process.env), ELECTRON_RUN_AS_NODE: undefined, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  });
  if (r.error) {
    stderr(`PUBLISH-FAILED: could not run gh: ${r.error.message}\n`);
    return 1;
  }
  return r.status ?? 1;
}

if (require.main === module) process.exit(runLaunchPublish(process.argv.slice(2)));
