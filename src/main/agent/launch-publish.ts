// The publish wrapper of the review sessions a PR card or a group heading
// launches (`main/review-publish.ts` writes the wrapper script that starts
// this): `<electron or node> launch-publish.js <dir> review <owner/repo>
// <number> <review.json>`.
//
// Claude Code's auto mode refuses a raw `gh api -X POST …/reviews` with no
// reason, and no allow rule can pin a `gh api` call down. One allow rule for
// this wrapper's absolute path can, because the wrapper admits exactly one
// write: a review — APPROVE, REQUEST_CHANGES or COMMENT, bound to a commit
// with `commit_id` — on a PR PR Dashboard launched a review of, checked with
// the PR agent's own parser (`parseReview`), rebuilt from its allowed fields
// and posted with `gh api` to that PR's host. Anything else prints
// PUBLISH-REJECTED and exits 2 without calling gh. gh's own output and exit
// status pass through, so the session sees the created review or the error.
//
// Unlike the PR agent's `capture.ts`, it really posts: a launched session is
// the user's own, and the publication rules in its prompt decide what it may
// post. It lives in `agent/` because that folder is unpacked from the asar.
//
// Run with ELECTRON_RUN_AS_NODE=1, like the guard hook; no Electron imports.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parsePublishCall, parseReview, PLAN_FILE_MAX_BYTES, reviewPayload } from "../../shared/agent-publish";

/** One PR a review was launched for: the wrapper posts to it alone, on its host. */
export interface LaunchedReview {
  host: string;
  repo: string;
  number: number;
  /** When it was launched (ms), to drop old entries. */
  at: number;
}

export const LAUNCHES_FILE = "launches.json";

export const LAUNCH_PUBLISH_USAGE = "usage: pr-review-publish.sh review <owner/repo> <number> <absolute path of the review JSON>";

/** "/c/Users/x" (Git Bash, when its own path conversion didn't apply) → "C:\Users\x" on Windows. */
function nativePath(p: string): string {
  const m = /^\/([A-Za-z])\/(.*)$/.exec(p);
  return process.platform === "win32" && m ? `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, "\\")}` : p;
}

export function readLaunches(dir: string): LaunchedReview[] {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, LAUNCHES_FILE), "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (e): e is LaunchedReview =>
        typeof e === "object" && e !== null &&
        typeof e.host === "string" && /^[a-z0-9.-]+(:\d+)?$/.test(e.host) &&
        typeof e.repo === "string" && typeof e.number === "number" && typeof e.at === "number",
    );
  } catch {
    return [];
  }
}

/** The `gh api` call one checked review becomes, or why it is refused. */
export function launchPublishCall(
  launches: readonly LaunchedReview[],
  args: readonly string[],
  readFile: (file: string) => string = (f) => fs.readFileSync(f, "utf8"),
): { gh: string[]; input: string } | { error: string } {
  if (args[0] !== "review") return { error: LAUNCH_PUBLISH_USAGE };
  const parsed = parsePublishCall(args);
  if (!parsed.ok) return { error: parsed.error };
  const call = parsed.value;
  if (call.sub !== "review") return { error: LAUNCH_PUBLISH_USAGE };
  const hosts = [
    ...new Set(launches.filter((l) => l.repo.toLowerCase() === call.repo.toLowerCase() && l.number === call.number).map((l) => l.host)),
  ];
  if (hosts.length === 0) return { error: `PR Dashboard launched no review of ${call.repo}#${call.number}` };
  if (hosts.length > 1) return { error: `${call.repo}#${call.number} was launched on several hosts (${hosts.join(", ")}); post it from GitHub` };
  const file = nativePath(call.file);
  if (!path.isAbsolute(file)) return { error: `give the review file's absolute path, got: ${call.file}` };
  let text: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { error: `no such file: ${call.file}` };
    if (st.size > PLAN_FILE_MAX_BYTES) return { error: `${call.file} is larger than ${PLAN_FILE_MAX_BYTES} bytes` };
    text = readFile(file);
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
  const host = hosts[0];
  return {
    gh: ["api", `repos/${call.repo}/pulls/${call.number}/reviews`, "--method", "POST", "--input", "-", ...(host === "github.com" ? [] : ["--hostname", host])],
    input: JSON.stringify(reviewPayload(review.value)),
  };
}

function main(): void {
  const dir = process.argv[2] ?? "";
  const call = launchPublishCall(readLaunches(dir), process.argv.slice(3));
  if ("error" in call) {
    process.stderr.write(`PUBLISH-REJECTED: ${call.error}\n`);
    process.exit(2);
  }
  const r = spawnSync("gh", call.gh, {
    input: call.input,
    stdio: ["pipe", "inherit", "inherit"],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    windowsHide: true,
  });
  if (r.error) {
    process.stderr.write(`PUBLISH-FAILED: could not run gh: ${r.error.message}\n`);
    process.exit(1);
  }
  process.exit(r.status ?? 1);
}

if (require.main === module) main();
