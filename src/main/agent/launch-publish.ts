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
// a review of in the last day. The review is checked with the PR agent's own
// parser (`parseReview`); the wrapper then:
//   1. reads the PR's head and refuses unless it is the reviewed commit;
//   2. turns each comment's file line into the diff position GitHub takes,
//      from the PR's own patch (`shared/review-positions.ts`); a line the
//      diff does not show is refused and nothing is posted; then reads the
//      head again, so the positions and `commit_id` name the same diff;
//   3. posts one review with `gh api` to that PR's host, unsigned;
//   4. reads the posted comments back and checks each one's path, position and
//      line. A mismatch exits 1 and names the comments; it is not retried.
// The switches are read again from settings.json at each call, so one turned
// off since the launch takes effect at once; a file that can't be read allows
// nothing. Anything refused prints PUBLISH-REJECTED and exits 2 without
// posting. gh's output passes through for the review that was created.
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

import { parsePublishCall, parseReview, PLAN_FILE_MAX_BYTES, type PublishStep, type ReviewEvent } from "../../shared/agent-publish";
import { consentedEvents } from "../../shared/claude-launch";
import { validateClaude } from "../../shared/config";
import { checkLanded, placeComments, placedReviewPayload, type ChangedFile, type LandedComment } from "../../shared/review-positions";
import { nativePath } from "./capture";

type ReviewStep = Extract<PublishStep, { kind: "review" }>;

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

/**
 * How the wrapper was started: `auto` is `pr-review-publish.sh`, which the
 * allow rule lets run unasked, so it posts only the events the switches allow;
 * `confirmed` is `pr-review-confirm.sh`, which no allow rule matches, so Claude
 * Code asks the user before each call — it posts the event the user picked,
 * with every other check the same. The script writes the mode before the
 * session's own arguments, so a session cannot choose it.
 */
export type PublishMode = "auto" | "confirmed";
export const PUBLISH_MODES: readonly PublishMode[] = ["auto", "confirmed"];

const EVENTS: readonly ReviewEvent[] = ["APPROVE", "REQUEST_CHANGES", "COMMENT"];

/** GitHub's file list is read in pages of this size; a review over this many inline comments cannot be read back in one page. */
const PAGE = 100;
const MAX_FILE_PAGES = 30;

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

/** A checked review call: the PR, the commit it is bound to, the review, and the host it goes to. */
export interface LaunchedCall {
  repo: string;
  number: number;
  host: string;
  commitId: string;
  review: ReviewStep;
}

/** The checks that need no network: the call's shape, its launch, its file, the review and its switches. */
export function launchPublishCall(
  launches: readonly LaunchedReview[],
  args: readonly string[],
  opts: { now?: number; platform?: NodeJS.Platform; current: readonly ReviewEvent[]; mode?: PublishMode },
): LaunchedCall | { error: string } {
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
  if (opts.mode === "confirmed") {
    // The user approved this very call in Claude Code's prompt: the switches don't decide it.
  } else if (!allowed.includes(review.value.event)) {
    return {
      error:
        `PR Dashboard Settings do not authorize ${review.value.event} for this launch` +
        (allowed.length ? ` (allowed: ${allowed.join(", ")})` : "") +
        "; report the verdict in chat",
    };
  }
  if (opts.mode !== "confirmed" && !opts.current.includes(review.value.event)) {
    return { error: `PR Dashboard Settings no longer authorize ${review.value.event}; report the verdict in chat` };
  }
  if (review.value.comments.length > PAGE) {
    return { error: `a review has at most ${PAGE} inline comments here (${review.value.comments.length} given); split it` };
  }
  return { repo: call.repo, number: call.number, host: hosts[0], commitId: review.value.commitId, review: review.value };
}

/** The result of one `gh` run: its exit status and what it printed on stdout. */
export interface GhResult {
  status: number | null;
  stdout: string;
  error?: Error;
}

/** How the wrapper starts gh: `spawnSync`'s shape, injectable for tests. */
export type GhSpawn = (
  cmd: string,
  args: string[],
  opts: { cwd: string; input: string; env: NodeJS.ProcessEnv },
) => GhResult;

/** A page of 100 files with their patches can pass spawnSync's 1 MiB default; gh would be killed and nothing posted. */
const GH_MAX_BUFFER = 64 * 1024 * 1024;

const spawnGh: GhSpawn = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { ...opts, encoding: "utf8", maxBuffer: GH_MAX_BUFFER, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? "", error: r.error };
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * One wrapper call: `args` is `<dir> <settings.json> review …`; returns the
 * exit status. gh starts in `dir`, the wrapper's own folder, never in the
 * session's folder: Windows looks for a bare command in the working folder
 * before PATH, and the session's folder is the PR's checkout, so a `gh.exe`
 * committed there would otherwise run with the user's token.
 */
export function runLaunchPublish(
  args: readonly string[],
  deps: { spawn?: GhSpawn; stderr?: (line: string) => void; stdout?: (text: string) => void; env?: NodeJS.ProcessEnv } = {},
): number {
  const stderr = deps.stderr ?? ((line: string) => void process.stderr.write(line));
  const stdout = deps.stdout ?? ((text: string) => void process.stdout.write(text));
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
  const mode = args[2] as PublishMode;
  if (!PUBLISH_MODES.includes(mode)) {
    stderr(`PUBLISH-REJECTED: unknown wrapper mode: ${args[2] ?? ""}\n`);
    return 2;
  }
  const call = launchPublishCall(readLaunches(dir), args.slice(3), { current: currentEvents(settings), mode });
  if ("error" in call) {
    stderr(`PUBLISH-REJECTED: ${call.error}\n`);
    return 2;
  }
  const { repo, number, host, commitId, review } = call;
  const hostArgs = host === "github.com" ? [] : ["--hostname", host];
  const spawn = deps.spawn ?? spawnGh;
  const env = { ...(deps.env ?? process.env), ELECTRON_RUN_AS_NODE: undefined, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
  const gh = (ghArgs: string[], input = ""): GhResult => spawn("gh", [...ghArgs, ...hostArgs], { cwd: dir, input, env });
  const failed = (r: GhResult, what: string): string | null => {
    if (r.error) return `PUBLISH-FAILED: could not run gh to ${what}: ${r.error.message}`;
    if (r.status !== 0) return `PUBLISH-FAILED: gh could not ${what} (exit ${r.status ?? 1})`;
    return null;
  };
  const rejected = (msg: string): number => {
    stderr(`PUBLISH-REJECTED: ${msg}\n`);
    return 2;
  };

  // The PR's head must be the commit the review was checked against: null when it is, else the exit status.
  const checkHead = (): number | null => {
    const head = gh(["api", `repos/${repo}/pulls/${number}`]);
    const headErr = failed(head, "read the PR");
    if (headErr) {
      stderr(`${headErr}\n`);
      return 1;
    }
    let headSha = "";
    try {
      const pr: unknown = JSON.parse(head.stdout);
      const h = isObj(pr) && isObj(pr.head) ? pr.head.sha : undefined;
      headSha = typeof h === "string" ? h.toLowerCase() : "";
    } catch {
      // Left empty: refused below.
    }
    if (!headSha) {
      stderr("PUBLISH-FAILED: could not read the PR's head commit\n");
      return 1;
    }
    if (headSha !== commitId.toLowerCase()) {
      return rejected(`the PR head is now ${headSha}, not the commit ${commitId} the review was checked against; review the new head first`);
    }
    return null;
  };

  // 1. The PR's head must still be the commit the review was checked against.
  const before = checkHead();
  if (before !== null) return before;

  // 2. Each comment's file line becomes the diff position of this commit's patch.
  let placed: ReturnType<typeof placeComments> = { ok: true, comments: [] };
  if (review.comments.length > 0) {
    const files: ChangedFile[] = [];
    let capped = false;
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const r = gh(["api", `repos/${repo}/pulls/${number}/files?per_page=${PAGE}&page=${page}`]);
      const filesErr = failed(r, "read the PR's files");
      if (filesErr) {
        stderr(`${filesErr}\n`);
        return 1;
      }
      let batch: unknown;
      try {
        batch = JSON.parse(r.stdout);
      } catch {
        stderr("PUBLISH-FAILED: the PR's file list is not JSON\n");
        return 1;
      }
      if (!Array.isArray(batch)) {
        stderr("PUBLISH-FAILED: the PR's file list is not an array\n");
        return 1;
      }
      for (const f of batch) {
        if (!isObj(f) || typeof f.filename !== "string") continue;
        files.push({ filename: f.filename, ...(typeof f.patch === "string" ? { patch: f.patch } : {}) });
      }
      if (batch.length < PAGE) break;
      if (page === MAX_FILE_PAGES) capped = true;
    }
    placed = placeComments(review.comments, files, capped ? { listCapped: MAX_FILE_PAGES * PAGE } : {});
    if (!placed.ok) {
      stderr(`PUBLISH-REJECTED: ${placed.errors.length} comment(s) cannot be placed on the diff; nothing was posted:\n`);
      for (const e of placed.errors) stderr(`  ${e}\n`);
      return 2;
    }
    // The positions come from the files read just now: a push since the first head check would put them on another diff than commit_id's.
    const after = checkHead();
    if (after !== null) return after;
  }

  // 3. One review, posted once. A failure is reported as gh gave it — its exit status and the answer it printed; nothing is retried.
  const payload = placedReviewPayload(review.event, review.body, commitId, placed.comments);
  const post = gh(["api", `repos/${repo}/pulls/${number}/reviews`, "--method", "POST", "--input", "-"], JSON.stringify(payload));
  if (post.error || post.status !== 0) {
    if (post.stdout) stdout(post.stdout);
    if (post.error) stderr(`PUBLISH-FAILED: could not run gh to post the review: ${post.error.message}\n`);
    return post.status ?? 1;
  }
  stdout(post.stdout);
  let reviewId: unknown;
  try {
    const created: unknown = JSON.parse(post.stdout);
    reviewId = isObj(created) ? created.id : undefined;
  } catch {
    // Left undefined: reported below.
  }
  if (placed.comments.length === 0) return 0;

  // 4. Read the comments back: each must be on its path at its position, on the line asked for.
  if (typeof reviewId !== "number") {
    stderr(`PUBLISH-CHECK-FAILED: the review was posted, but gh's answer names no review id, so its ${placed.comments.length} comment(s) could not be read back\n`);
    return 1;
  }
  const back = gh(["api", `repos/${repo}/pulls/${number}/reviews/${reviewId}/comments?per_page=${PAGE}`]);
  const backErr = failed(back, `read review ${reviewId} back`);
  if (backErr) {
    stderr(`PUBLISH-CHECK-FAILED: the review ${reviewId} was posted, but ${backErr.replace(/^PUBLISH-FAILED: /, "")}\n`);
    return 1;
  }
  let landed: unknown;
  try {
    landed = JSON.parse(back.stdout);
  } catch {
    landed = undefined;
  }
  if (!Array.isArray(landed)) {
    stderr(`PUBLISH-CHECK-FAILED: the review ${reviewId} was posted, but its comments could not be read back\n`);
    return 1;
  }
  const problems = checkLanded(placed.comments, landed.filter(isObj) as LandedComment[]);
  if (problems.length > 0) {
    stderr(`PUBLISH-CHECK-FAILED: review ${reviewId} was posted, but ${problems.length} problem(s) with its comments (not retried):\n`);
    for (const p of problems) stderr(`  ${p}\n`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exit(runLaunchPublish(process.argv.slice(2)));
