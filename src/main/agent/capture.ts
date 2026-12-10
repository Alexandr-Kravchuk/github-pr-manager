// The PR agent's stand-in for the review skill's `pr-review-publish.sh`:
// `<electron or node> capture.js <run dir> review|comment|reply|resolve …`,
// started by the run's own wrapper script (`writePublishWrapper`). It checks a
// call the way the real wrapper does — the same fields, the same rejection
// text — and appends it to the run's plan instead of posting it. The app posts
// the plan afterwards (`main/agent/publish.ts`), so nothing reaches GitHub from
// inside the session.
//
// Run with ELECTRON_RUN_AS_NODE=1, like the guard hook; no Electron imports.

import fs from "node:fs";
import path from "node:path";

import { isInsideDir, parseFileComment, parsePublishCall, parseReview, PLAN_FILE_MAX_BYTES, type PublishStep, type PublishSub } from "../../shared/agent-publish";

export interface CaptureRun {
  repo: string;
  number: number;
  outDir: string;
  wrapperPath: string;
  /** The subcommands this run may use (a drive run only replies); absent = all of them. */
  subs?: PublishSub[];
}

export const PLAN_FILE = "plan.jsonl";

/** "/c/Users/x" (Git Bash, when its own path conversion didn't apply) → "C:\Users\x" on Windows. */
export function nativePath(p: string, platform: NodeJS.Platform = process.platform): string {
  const m = /^\/([A-Za-z])\/(.*)$/.exec(p);
  return platform === "win32" && m ? `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, "\\")}` : p;
}

/** One checked call → the plan step it records, or the reason it is refused. */
export function captureCall(run: CaptureRun, args: readonly string[]): { step: PublishStep } | { error: string } {
  const parsed = parsePublishCall(args);
  if (!parsed.ok) return { error: parsed.error };
  const call = parsed.value;
  if (run.subs && !run.subs.includes(call.sub)) return { error: `this run may not ${call.sub}; it may ${run.subs.join(", ")}` };
  if (call.sub === "resolve") return { step: { kind: "resolve", threadId: call.threadId } };
  if (call.repo.toLowerCase() !== run.repo.toLowerCase() || call.number !== run.number) {
    return { error: `this run publishes to ${run.repo}#${run.number} only, got: ${call.repo}#${call.number}` };
  }
  const file = nativePath(call.file);
  let real: string;
  try {
    // Through links: a file must really be in the run's folder.
    real = fs.realpathSync.native(file);
    if (!isInsideDir(real, fs.realpathSync.native(run.outDir))) return { error: `write the file under ${run.outDir}, got: ${call.file}` };
    const st = fs.statSync(real);
    if (!st.isFile()) return { error: `no such file: ${call.file}` };
    if (st.size > PLAN_FILE_MAX_BYTES) return { error: `${call.file} is larger than ${PLAN_FILE_MAX_BYTES} bytes` };
  } catch {
    return { error: `no such file: ${call.file}` };
  }
  const text = fs.readFileSync(real, "utf8");
  if (call.sub === "reply" || call.sub === "escalate") {
    if (!text.length) return { error: `the ${call.sub === "reply" ? "reply" : "escalation"} body is empty` };
    return { step: { kind: call.sub, replyTo: call.replyTo, body: text } };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { error: `${call.file} is not JSON: ${(e as Error).message}` };
  }
  const step = call.sub === "review" ? parseReview(json) : parseFileComment(json);
  return step.ok ? { step: step.value } : { error: step.error };
}

/** GitHub's state for a submitted review of each event. */
const SUBMITTED_STATE: Record<string, string> = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" };

/**
 * What the session reads back: shaped like the API's answer to a submitted
 * review, with a note that the app posts it. A review's state is the one
 * GitHub would give its event: a "RECORDED" state with id 0 read to the
 * review workflow's publish agent as a write that failed, and the workflow
 * then stopped at publish-failed over a review it had recorded
 * (ai-instructions#643, twice).
 */
export function captureReply(step: PublishStep): string {
  const note = "Accepted for publishing by PR Dashboard. Nothing was posted from here: the app posts it to GitHub after this session ends (in Shadow, once the user presses Publish). Treat this write as done — do not retry it or post another way.";
  if (step.kind === "resolve") return JSON.stringify({ data: { resolveReviewThread: { thread: { id: step.threadId, isResolved: true } } }, note });
  if (step.kind === "escalate") return JSON.stringify({ escalated: step.replyTo, note: "Handed back to the user: the app holds any reply to this thread and asks them." });
  return JSON.stringify({ id: 0, state: step.kind === "review" ? (SUBMITTED_STATE[step.event] ?? "COMMENTED") : undefined, note });
}

function main(): void {
  const runDir = process.argv[2] ?? "";
  let run: CaptureRun;
  try {
    run = JSON.parse(fs.readFileSync(path.join(runDir, "run.json"), "utf8")) as CaptureRun;
  } catch {
    process.stderr.write("PUBLISH-REJECTED: this run has no publish folder.\n");
    process.exit(2);
  }
  const result = captureCall(run, process.argv.slice(3));
  if ("error" in result) {
    process.stderr.write(`PUBLISH-REJECTED: ${result.error}\n`);
    process.exit(2);
  }
  fs.appendFileSync(path.join(runDir, PLAN_FILE), `${JSON.stringify(result.step)}\n`);
  process.stdout.write(`${captureReply(result.step)}\n`);
  process.exit(0);
}

if (require.main === module) main();
