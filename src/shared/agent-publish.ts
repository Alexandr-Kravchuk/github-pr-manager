// What a review session prepared to post, as the app captures it.
//
// The review skill publishes through a `publishCommand` — a script named
// `pr-review-publish.sh` that performs exactly four GitHub writes (a review
// event, a file-level comment, an in-thread reply, a thread resolve). The app
// hands every review session its own script of that name, which does not post
// at all: it checks the call the way the real wrapper does and records it in
// the run's plan. The app then posts the plan itself — at once in On, on your
// Publish in Shadow — and adds the signature, so nothing the model writes can
// reach GitHub on its own or drop the signature.
//
// Node-free and pure: the capture script, the guard hook and the app all parse
// through these functions, and the tests run them without a session.

import type { ReviewPublicationConsent } from "./types";
import type { ApproveHold } from "./agent-view";

export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

export interface PlanComment {
  path: string;
  body: string;
  line?: number;
  startLine?: number;
  side?: "LEFT" | "RIGHT";
  startSide?: "LEFT" | "RIGHT";
  subjectType?: "line" | "file";
}

export type PublishStep =
  | { kind: "review"; event: ReviewEvent; body: string; commitId?: string; comments: PlanComment[] }
  | { kind: "comment"; comment: PlanComment; commitId: string }
  | { kind: "reply"; replyTo: number; body: string }
  | { kind: "resolve"; threadId: string }
  /**
   * Not a GitHub write: the session hands a thread back to you instead of
   * answering in it (a re-review never argues with the author on your
   * behalf). The app drops any reply to that thread and lists it for you.
   */
  | { kind: "escalate"; replyTo: number; body: string }
  /**
   * A comment in the PR's conversation — the app's own, never the session's:
   * the diagrams it drew (`agent-diagrams.ts`). The capture script has no such
   * write and `readPlanLines` reads none back, so a session can't add one.
   */
  | { kind: "note"; body: string; label: string };

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** The real wrapper's limit on a payload file. */
export const PLAN_FILE_MAX_BYTES = 1_048_576;

const fail = <T>(error: string): Parsed<T> => ({ ok: false, error });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isSide = (v: unknown): v is "LEFT" | "RIGHT" => v === "LEFT" || v === "RIGHT";

/** One inline or file-level comment: the fields the comment APIs take, nothing else. */
export function parseComment(raw: unknown): Parsed<PlanComment> {
  if (!isObj(raw)) return fail("a comment must be an object");
  if (typeof raw.path !== "string" || raw.path.length === 0) return fail("a comment needs a path");
  if (typeof raw.body !== "string" || raw.body.length === 0) return fail("a comment needs a body");
  const c: PlanComment = { path: raw.path, body: raw.body };
  if (raw.line != null) {
    if (typeof raw.line !== "number" || !Number.isInteger(raw.line)) return fail("line must be a number");
    c.line = raw.line;
  }
  if (raw.start_line != null) {
    if (typeof raw.start_line !== "number" || !Number.isInteger(raw.start_line)) return fail("start_line must be a number");
    c.startLine = raw.start_line;
  }
  if (raw.side != null) {
    if (!isSide(raw.side)) return fail("side must be LEFT or RIGHT");
    c.side = raw.side;
  }
  if (raw.start_side != null) {
    if (!isSide(raw.start_side)) return fail("start_side must be LEFT or RIGHT");
    c.startSide = raw.start_side;
  }
  if (raw.subject_type != null) {
    if (raw.subject_type !== "line" && raw.subject_type !== "file") return fail("subject_type must be line or file");
    c.subjectType = raw.subject_type;
  }
  return { ok: true, value: c };
}

function parseSha(raw: Record<string, unknown>): Parsed<string | undefined> {
  if (raw.commit_id == null) return { ok: true, value: undefined };
  if (typeof raw.commit_id !== "string" || !/^[0-9a-f]{40}$/.test(raw.commit_id)) return fail("commit_id must be a 40-hex SHA");
  return { ok: true, value: raw.commit_id };
}

/** The review event's JSON: `{event, body, commit_id, comments}`. */
export function parseReview(raw: unknown): Parsed<Extract<PublishStep, { kind: "review" }>> {
  if (!isObj(raw)) return fail("the review must be a JSON object");
  if (raw.event !== "APPROVE" && raw.event !== "REQUEST_CHANGES" && raw.event !== "COMMENT") {
    return fail("event must be APPROVE, REQUEST_CHANGES or COMMENT");
  }
  if (raw.body != null && typeof raw.body !== "string") return fail("body must be a string");
  const sha = parseSha(raw);
  if (!sha.ok) return sha;
  const comments: PlanComment[] = [];
  if (raw.comments != null) {
    if (!Array.isArray(raw.comments)) return fail("comments must be an array");
    for (const c of raw.comments) {
      const p = parseComment(c);
      if (!p.ok) return p;
      comments.push(p.value);
    }
  }
  const step: Extract<PublishStep, { kind: "review" }> = { kind: "review", event: raw.event, body: (raw.body as string | undefined) ?? "", comments };
  if (sha.value) step.commitId = sha.value;
  return { ok: true, value: step };
}

/** A file-level (or single inline) comment's JSON; it needs `commit_id`. */
export function parseFileComment(raw: unknown): Parsed<Extract<PublishStep, { kind: "comment" }>> {
  const c = parseComment(raw);
  if (!c.ok) return c;
  const sha = parseSha(raw as Record<string, unknown>);
  if (!sha.ok) return sha;
  if (!sha.value) return fail("a pull-request comment needs commit_id");
  return { ok: true, value: { kind: "comment", comment: c.value, commitId: sha.value } };
}

/** A call of the wrapper, as its arguments say. */
export type PublishCall =
  | { sub: "review" | "comment"; repo: string; number: number; file: string }
  | { sub: "reply" | "escalate"; repo: string; number: number; replyTo: number; file: string }
  | { sub: "resolve"; threadId: string };

/** The wrapper's subcommands: the skill's four, and the app's own `escalate`. A run's guard file names the ones it may use. */
export const PUBLISH_SUBS = ["review", "comment", "reply", "resolve", "escalate"] as const;
export type PublishSub = (typeof PUBLISH_SUBS)[number];

/** The wrapper's usage line: its rejection text, and what the guard's hints and a run's rules quote. */
export const PUBLISH_USAGE =
  "usage: pr-review-publish.sh review|comment <owner/repo> <number> <file.json> | reply|escalate <owner/repo> <number> <comment-id> <body.txt> | resolve <thread-id>";
const USAGE = PUBLISH_USAGE;

function checkRepo(v: string): Parsed<string> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(v)) return fail(`owner/repo must look like owner/name, got: ${v}`);
  const name = v.split("/")[1];
  if (name === "." || name === "..") return fail(`owner/repo must look like owner/name, got: ${v}`);
  return { ok: true, value: v };
}

function checkNumber(v: string): Parsed<number> {
  return /^[1-9][0-9]{0,9}$/.test(v) ? { ok: true, value: Number(v) } : fail(`the PR number must be a positive integer, got: ${v}`);
}

/** The words after the wrapper's path → the call, or the wrapper's own rejection text. */
export function parsePublishCall(args: readonly string[]): Parsed<PublishCall> {
  const [sub, ...rest] = args;
  if (sub === "review" || sub === "comment") {
    if (rest.length !== 3) return fail(USAGE);
    const repo = checkRepo(rest[0]);
    if (!repo.ok) return repo;
    const n = checkNumber(rest[1]);
    if (!n.ok) return n;
    return { ok: true, value: { sub, repo: repo.value, number: n.value, file: rest[2] } };
  }
  if (sub === "reply" || sub === "escalate") {
    if (rest.length !== 4) return fail(USAGE);
    const repo = checkRepo(rest[0]);
    if (!repo.ok) return repo;
    const n = checkNumber(rest[1]);
    if (!n.ok) return n;
    if (!/^[1-9][0-9]{0,15}$/.test(rest[2])) return fail(`the comment id must be a positive integer, got: ${rest[2]}`);
    return { ok: true, value: { sub, repo: repo.value, number: n.value, replyTo: Number(rest[2]), file: rest[3] } };
  }
  if (sub === "resolve") {
    if (rest.length !== 1) return fail(USAGE);
    if (!/^PRRT_[A-Za-z0-9_-]{1,100}$/.test(rest[0])) return fail(`a thread id must look like PRRT_…, got: ${rest[0]}`);
    return { ok: true, value: { sub, threadId: rest[0] } };
  }
  return fail(USAGE);
}

/** "C:\a\b" or "C:/a/b" → "/c/a/b", the form Git Bash (and the review skill) uses; POSIX paths unchanged. */
export function gitBashPath(p: string): string {
  const drive = /^([A-Za-z]):[\\/]/.exec(p);
  return drive ? `/${drive[1].toLowerCase()}/${p.slice(3).replace(/\\/g, "/")}` : p.replace(/\\/g, "/");
}

/** One spelling of a path to compare by: Git Bash form, no trailing slash, case-folded (Windows paths are case-insensitive). */
function pathKey(p: string): string {
  const g = gitBashPath(p.trim()).replace(/\/+$/, "");
  return /^\/[a-z]\//.test(g) ? g.toLowerCase() : g;
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/** Whether `file` is inside `dir` (never `dir` itself), with no `..` or `.` segment that could step out. */
export function isInsideDir(file: string, dir: string): boolean {
  const f = pathKey(file);
  if (f.split("/").some((seg) => seg === ".." || seg === ".")) return false;
  const d = pathKey(dir);
  return f.startsWith(`${d}/`) && f.length > d.length + 1;
}

/**
 * Whether the review skill will take this path as its publishCommand: it
 * accepts only an absolute path to `pr-review-publish.sh` of letters, digits,
 * `. _ - /` and no `..` — a path with a space (a user folder, "PR Dashboard")
 * makes it fall back to plain `gh api` writes, which the guard refuses.
 */
export function isUsableWrapperPath(p: string): boolean {
  const g = gitBashPath(p);
  return /^\/[A-Za-z0-9._/-]*\/pr-review-publish\.sh$/.test(g) && !g.split("/").includes("..");
}

/** The body with the signature under it. The app adds it; the session never sees a way around it. */
export function signedBody(body: string, signature: string): string {
  const b = body.trimEnd();
  return b ? `${b}\n\n${signature}` : signature;
}

/** One GitHub write of a plan, ready for `gh api`. */
export interface PublishRequest {
  /** What it posts, for errors and the log: "review", "comment on a.ts", … */
  label: string;
  endpoint: string;
  /** The JSON sent with `--input`. A GraphQL call carries `{query, variables}`. */
  body: Record<string, unknown>;
  /** A review whose verdict went out as a comment because its automatic opt-in is off. */
  consentHeld?: "APPROVE" | "REQUEST_CHANGES";
  /** A review whose APPROVE went out as a comment because of its own result (`resultHold`), and why. */
  resultHeld?: ApproveHold;
  /** A review whose APPROVE went out as a comment because it was not bound to the reviewed commit. */
  unboundHeld?: true;
}

/** Whether the saved opt-in (Settings › Integrations › Claude) lets an automatic review post this verdict. */
export function verdictConsented(event: ReviewEvent, consent: ReviewPublicationConsent | null | undefined): boolean {
  if (event === "APPROVE") return consent?.autoApproveReviews === true;
  if (event === "REQUEST_CHANGES") return consent?.autoRequestChangesReviews === true;
  return true;
}

export const CONSENT_HELD_NOTE: Record<"APPROVE" | "REQUEST_CHANGES", string> = {
  APPROVE: "_The agent would approve, but automatic Approve is off in PR Dashboard Settings — posted as a comment._",
  REQUEST_CHANGES: "_The agent would request changes, but automatic Request changes is off in PR Dashboard Settings — posted as a comment._",
};

export interface PublishContext {
  repo: string;
  number: number;
  signature: string;
  /** An approve becomes a plain comment (Settings › Agent › hold approve while another reviewer's change request is open). */
  holdApprove: boolean;
  /**
   * Read the current opt-ins before automatic GitHub writes: a verdict without
   * its opt-in goes out as a comment. Absent for a Publish you clicked, which
   * is its own authorization.
   */
  currentReviewConsent?: () => ReviewPublicationConsent | null;
  /**
   * An automatic review whose own result holds its APPROVE back
   * (`resultApproveHold`): it lists a Blocker or a Major (`findings`), or
   * nothing says it is clean (`unverified`). The APPROVE goes out as a comment
   * with the note of that reason. Absent for a Publish you clicked.
   */
  resultHold?: ApproveHold | null;
  /**
   * The commit an automatic review's APPROVE must be bound to: the head its run
   * reviewed. Present (null when unknown) only for automatic writes. Without a
   * `commit_id` GitHub applies an approval to whatever the head is when the
   * request lands, so one that names no commit gets this one, and one that
   * names another commit — or none known — goes out as a comment.
   */
  approveHeadSha?: string | null;
  /** Re-review: resolve threads (Settings › Agent › re-review: resolve). Absent = yes. */
  allowResolve?: boolean;
  /** Re-review: approve once your threads are closed (Settings › Agent › re-review: approve). Absent = yes; off turns an approve into a comment. */
  allowApprove?: boolean;
  /** Writes set aside when the run ended (`HeldWrite`): they are not posted, and the rest goes out without them. */
  held?: ReadonlyArray<Pick<HeldWrite, "replyTo" | "threadId">>;
  /**
   * A reply to a comment in the middle of a thread you opened, by the comment
   * it names → the thread's first comment, where it is posted instead: GitHub
   * takes replies to a thread's first comment only. Filled by the publish
   * check, which verified each root is on this PR and yours.
   */
  replyRoots?: ReadonlyMap<number, number>;
  /**
   * The lines of the PR's diff an inline comment may sit on, by file
   * (`diffLinesOf`). A review's inline comment on any other line goes into the
   * review's body instead: GitHub refuses the whole review over one comment it
   * can't place ("Line could not be resolved", HTTP 422). Absent: unknown, and
   * every comment stays inline.
   */
  diffLines?: DiffLines;
}

/** Per file, the diff lines GitHub takes an inline comment on; null when its patch isn't known (binary, too large). */
export type DiffLines = ReadonlyMap<string, { right: ReadonlySet<number>; left: ReadonlySet<number> } | null>;

/**
 * The commentable lines of each file from GitHub's `pulls/<n>/files` answer:
 * a hunk's added and context lines on the RIGHT side, its removed and context
 * lines on the LEFT.
 */
export function diffLinesOf(files: ReadonlyArray<{ filename?: unknown; patch?: unknown }>): DiffLines {
  const out = new Map<string, { right: Set<number>; left: Set<number> } | null>();
  for (const f of files) {
    if (typeof f.filename !== "string") continue;
    if (typeof f.patch !== "string") {
      out.set(f.filename, null);
      continue;
    }
    const right = new Set<number>();
    const left = new Set<number>();
    let l = 0;
    let r = 0;
    for (const line of f.patch.split("\n")) {
      const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (h) {
        l = Number(h[1]);
        r = Number(h[2]);
        continue;
      }
      if (line.startsWith("+")) right.add(r++);
      else if (line.startsWith("-")) left.add(l++);
      else if (line.startsWith(" ") || line === "") {
        right.add(r++);
        left.add(l++);
      }
    }
    out.set(f.filename, { right, left });
  }
  return out;
}

/** Whether GitHub can place a review's inline comment on the diff it knows; true when the diff isn't known. */
export function commentInDiff(c: PlanComment, diff: DiffLines | undefined): boolean {
  if (!diff) return true;
  if (!diff.has(c.path)) return false;
  const lines = diff.get(c.path);
  if (!lines || c.subjectType === "file" || c.line === undefined) return true;
  const on = (side: "LEFT" | "RIGHT" | undefined, n: number) => (side === "LEFT" ? lines.left : lines.right).has(n);
  return on(c.side, c.line) && (c.startLine === undefined || on(c.startSide ?? c.side, c.startLine));
}

/** A comment GitHub can't place inline, as a part of the review's body. */
function offDiffSection(comments: readonly PlanComment[]): string {
  const where = (c: PlanComment) => `\`${c.path}${c.line !== undefined ? `:${c.startLine !== undefined ? `${c.startLine}-` : ""}${c.line}` : ""}\``;
  return `**Outside the diff** — GitHub takes inline comments only on lines the PR changes:\n\n${comments.map((c) => `${where(c)}\n\n${c.body.trim()}`).join("\n\n---\n\n")}`;
}

/**
 * A reply or resolve the session recorded in a thread a colleague opened (or,
 * with no `author`, a reply to a comment in the middle of a thread whose first
 * comment GitHub doesn't name; in a thread you opened such a reply goes to its
 * first comment instead — `PublishContext.replyRoots`), or — `escalated` — a
 * reply in a thread of yours it handed back to you. A review answers and
 * resolves only in threads you opened, and not where the author pushed back, so the app sets it
 * aside when the run ends and shows it to you, instead of failing the whole
 * publish on it once you press Approve.
 */
export interface HeldWrite {
  kind: "reply" | "resolve";
  /** The comment a reply answers. */
  replyTo?: number;
  /** The thread a resolve closes. */
  threadId?: string;
  /** What the reply would have said. */
  body?: string;
  /** Who opened the thread, when GitHub said. */
  author: string | null;
  /** The thread on GitHub, when GitHub said. */
  url: string | null;
  /** A reply in a thread the session handed back to you (`escalate`): the author pushed back there. */
  escalated?: boolean;
}

/**
 * "a reply in anna's thread" — one held write as a person reads it, said the
 * same on the card and in a refused publish. No author on a reply: it answers
 * a comment in the middle of a thread whose first comment GitHub didn't name.
 */
export function heldLabel(h: Pick<HeldWrite, "kind" | "author" | "escalated">): string {
  if (h.kind === "reply" && h.escalated) return "a reply in a thread handed back to you";
  if (h.kind === "reply") return h.author ? `a reply in ${h.author}'s thread` : "a reply to a comment that doesn't open its thread";
  return `resolving ${h.author ? `${h.author}'s thread` : "a thread you didn't open"}`;
}

/** Comment ids the session handed back to you: replies to them are held back. */
function escalatedTargets(steps: readonly PublishStep[]): Set<number> {
  return new Set(steps.flatMap((s) => (s.kind === "escalate" ? [s.replyTo] : [])));
}

/**
 * The steps that become GitHub writes, in order: no escalations (they aren't
 * writes), no reply to a thread that was escalated, no resolve when resolving
 * is off. `planRequests` and the publish progress both count over this list.
 */
export function postedSteps(steps: readonly PublishStep[], ctx: Pick<PublishContext, "allowResolve" | "held">): PublishStep[] {
  const escalated = escalatedTargets(steps);
  const isHeld = heldTest(ctx.held ?? []);
  return steps.filter(
    (s) => s.kind !== "escalate" && !isHeld(s) && !(s.kind === "reply" && escalated.has(s.replyTo)) && !(s.kind === "resolve" && ctx.allowResolve === false),
  );
}

/** Whether a step is one of the writes set aside — the one test `postedSteps` and `summarizePlan` share. */
function heldTest(held: ReadonlyArray<Pick<HeldWrite, "replyTo" | "threadId">>): (s: PublishStep) => boolean {
  const replies = new Set(held.flatMap((h) => (h.replyTo !== undefined ? [h.replyTo] : [])));
  const threads = new Set(held.flatMap((h) => (h.threadId !== undefined ? [h.threadId] : [])));
  return (s) => (s.kind === "reply" && replies.has(s.replyTo)) || (s.kind === "resolve" && threads.has(s.threadId));
}

/** The reply that drops your comment in a thread where the author pushed back. */
export const DROP_REPLY = "Fair point — I'm dropping this.";

/**
 * Your choices on the threads the author pushed back on, as writes: "drop"
 * answers in the thread and resolves it; "keep" (or no choice) leaves it
 * open, as it is. `threadIds` maps a thread's first comment to its thread.
 */
export function disputeSteps(
  escalations: ReadonlyArray<{ replyTo: number }>,
  choices: Readonly<Record<string, "keep" | "drop">>,
  threadIds: ReadonlyMap<number, string>,
): PublishStep[] {
  const out: PublishStep[] = [];
  for (const e of escalations) {
    if (choices[String(e.replyTo)] !== "drop") continue;
    out.push({ kind: "reply", replyTo: e.replyTo, body: DROP_REPLY });
    const thread = threadIds.get(e.replyTo);
    if (thread) out.push({ kind: "resolve", threadId: thread });
  }
  return out;
}

export const UNBOUND_HELD_NOTE = "_The review would approve, but not for the commit it reviewed — posted as a comment._";

export const RESULT_HELD_NOTE: Record<ApproveHold, string> = {
  findings: "_The review would approve, but it lists a Blocker or a Major — posted as a comment until a person checks it._",
  unverified: "_The review would approve, but its result could not be confirmed free of a Blocker or a Major — posted as a comment until a person checks it._",
};

/** The same reasons in a card's headline and a request's label. */
export const RESULT_HELD_WHY: Record<ApproveHold, string> = {
  findings: "its review lists a Blocker or a Major",
  unverified: "its result could not be confirmed free of a Blocker or a Major",
};

export const HELD_APPROVE_NOTE = "_The agent would approve, but another reviewer's change request is still open — approve is held until it is addressed._";

function commentBody(c: PlanComment, signature: string | null): Record<string, unknown> {
  const out: Record<string, unknown> = { path: c.path, body: signature ? signedBody(c.body, signature) : c.body };
  if (c.line !== undefined) out.line = c.line;
  if (c.startLine !== undefined) out.start_line = c.startLine;
  if (c.side) out.side = c.side;
  if (c.startSide) out.start_side = c.startSide;
  if (c.subjectType) out.subject_type = c.subjectType;
  return out;
}

/**
 * A checked review as the reviews API takes it, rebuilt from its allowed
 * fields and unsigned: the publish wrapper of a review you launched yourself
 * (`main/agent/launch-publish.ts`) posts it under your name as written.
 */
export function reviewPayload(r: Extract<PublishStep, { kind: "review" }>): Record<string, unknown> {
  return {
    event: r.event,
    body: r.body,
    ...(r.commitId ? { commit_id: r.commitId } : {}),
    ...(r.comments.length ? { comments: r.comments.map((c) => commentBody(c, null)) } : {}),
  };
}

const RESOLVE_MUTATION ="mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}){ thread{ id isResolved } } }";

/**
 * The plan as GitHub writes, in the order the session made them. The review
 * body, a file-level comment and a reply each end with the signature; the
 * inline comments of a review sit under its signed body.
 */
export function planRequests(steps: readonly PublishStep[], ctx: PublishContext): PublishRequest[] {
  const base = `repos/${ctx.repo}/pulls/${ctx.number}`;
  // Read once per build: every review of the plan answers to the same opt-ins.
  const consent = ctx.currentReviewConsent?.();
  return postedSteps(steps, ctx).map((s): PublishRequest => {
    switch (s.kind) {
      case "review": {
        const held = ctx.holdApprove && s.event === "APPROVE";
        const noApprove = ctx.allowApprove === false && s.event === "APPROVE";
        // An automatic verdict without its opt-in goes out as a comment, like a held approve.
        const consentHeld =
          !held && !noApprove && s.event !== "COMMENT" && ctx.currentReviewConsent && !verdictConsented(s.event, consent) ? s.event : undefined;
        // An automatic approve over a Blocker or a Major (the workflow's "approve (minor issues)").
        const resultHeld = !held && !noApprove && !consentHeld && s.event === "APPROVE" && ctx.resultHold ? ctx.resultHold : undefined;
        // An automatic approve goes out only bound to the commit its run reviewed.
        const bindTo = ctx.approveHeadSha !== undefined && s.event === "APPROVE" ? ctx.approveHeadSha : undefined;
        const unboundHeld =
          !held && !noApprove && !consentHeld && !resultHeld && bindTo !== undefined &&
          (bindTo === null || (s.commitId !== undefined && s.commitId.toLowerCase() !== bindTo));
        const note = held
          ? HELD_APPROVE_NOTE
          : resultHeld
            ? RESULT_HELD_NOTE[resultHeld]
            : unboundHeld
              ? UNBOUND_HELD_NOTE
              : consentHeld
                ? CONSENT_HELD_NOTE[consentHeld]
                : null;
        const inline = s.comments.filter((c) => commentInDiff(c, ctx.diffLines));
        const moved = s.comments.filter((c) => !commentInDiff(c, ctx.diffLines));
        const text = [s.body.trimEnd(), moved.length > 0 ? offDiffSection(moved) : "", note ?? ""].filter(Boolean).join("\n\n");
        const body: Record<string, unknown> = {
          event: held || noApprove || resultHeld || unboundHeld || consentHeld ? "COMMENT" : s.event,
          body: signedBody(text, ctx.signature),
        };
        if (s.commitId) body.commit_id = s.commitId;
        else if (bindTo && !unboundHeld && body.event === "APPROVE") body.commit_id = bindTo;
        if (inline.length) body.comments = inline.map((c) => commentBody(c, null));
        const label = held
          ? "review (approve held)"
          : resultHeld
            ? `review (approve held: ${RESULT_HELD_WHY[resultHeld]})`
          : unboundHeld
            ? "review (approve held: not bound to the reviewed commit)"
          : consentHeld
            ? `review (${consentHeld.toLowerCase().replace("_", " ")} held: automatic publication off)`
            : `review (${s.event.toLowerCase().replace("_", " ")})`;
        return { label, endpoint: `${base}/reviews`, body, ...(consentHeld ? { consentHeld } : {}), ...(resultHeld ? { resultHeld } : {}), ...(unboundHeld ? { unboundHeld: true as const } : {}) };
      }
      case "comment":
        return { label: `comment on ${s.comment.path}`, endpoint: `${base}/comments`, body: { ...commentBody(s.comment, ctx.signature), commit_id: s.commitId } };
      case "reply":
        return { label: `reply to comment ${s.replyTo}`, endpoint: `${base}/comments/${ctx.replyRoots?.get(s.replyTo) ?? s.replyTo}/replies`, body: { body: signedBody(s.body, ctx.signature) } };
      case "resolve":
        return { label: `resolve ${s.threadId}`, endpoint: "graphql", body: { query: RESOLVE_MUTATION, variables: { id: s.threadId } } };
      case "note":
        return { label: s.label, endpoint: `repos/${ctx.repo}/issues/${ctx.number}/comments`, body: { body: signedBody(s.body, ctx.signature) } };
      case "escalate":
        // Filtered out by postedSteps; here only for the type checker.
        throw new Error("an escalation is not a GitHub write");
    }
  });
}

/** What the Board shows of a plan: enough to judge it, bounded in size. */
export interface PublishSummary {
  event: ReviewEvent | null;
  body: string;
  comments: Array<{ path: string; line?: number; body: string }>;
  replies: Array<{ replyTo: number; body: string }>;
  resolves: number;
  /** Threads handed back to you: what the author disagrees about, in a line. */
  escalations: Array<{ replyTo: number; body: string }>;
  /** The head the review was made against, when it says. */
  commitId?: string;
  /** Diagrams that go out with it, as one comment (set by the app after drawing, not by the session). */
  diagrams?: number;
  /** Replies and resolves in colleagues' threads: not posted, shown to you (set by the app when the run ends). */
  held?: HeldWrite[];
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * The plan as the Board shows it. `held` (a review's writes set aside when the
 * run ended) leaves them out the way `postedSteps` does, and lists them apart,
 * so what the card counts is what Publish sends.
 */
export function summarizePlan(steps: readonly PublishStep[], held: readonly HeldWrite[] = []): PublishSummary {
  const out: PublishSummary = { event: null, body: "", comments: [], replies: [], resolves: 0, escalations: [] };
  const escalated = escalatedTargets(steps);
  const isHeld = heldTest(held);
  for (const s of steps) {
    if (isHeld(s)) continue;
    if (s.kind === "review") {
      out.event = s.event;
      out.body = clip(s.body, 20_000);
      if (s.commitId) out.commitId = s.commitId;
      for (const c of s.comments) out.comments.push({ path: c.path, line: c.line, body: clip(c.body, 4_000) });
    } else if (s.kind === "comment") {
      out.comments.push({ path: s.comment.path, line: s.comment.line, body: clip(s.comment.body, 4_000) });
      out.commitId ??= s.commitId;
    } else if (s.kind === "reply") {
      if (!escalated.has(s.replyTo)) out.replies.push({ replyTo: s.replyTo, body: clip(s.body, 4_000) });
    } else if (s.kind === "escalate") {
      out.escalations.push({ replyTo: s.replyTo, body: clip(s.body, 1_000) });
    } else if (s.kind === "resolve") {
      out.resolves++;
    }
  }
  out.comments = out.comments.slice(0, 100);
  out.replies = out.replies.slice(0, 100);
  if (held.length > 0) out.held = held.map((h) => (h.body !== undefined ? { ...h, body: clip(h.body, 4_000) } : h));
  return out;
}

/** "Would approve, 3 comments, 1 reply" — the plan in one line. */
export function describePlan(p: PublishSummary): string {
  const parts: string[] = [];
  if (p.event === "APPROVE") parts.push("approve");
  else if (p.event === "REQUEST_CHANGES") parts.push("request changes");
  else if (p.event === "COMMENT") parts.push("comment");
  const n = (count: number, one: string, many: string) => (count ? `${count} ${count === 1 ? one : many}` : null);
  for (const part of [
    n(p.comments.length, "inline comment", "inline comments"),
    n(p.replies.length, "reply", "replies"),
    n(p.resolves, "resolve", "resolves"),
    n(p.escalations?.length ?? 0, "dispute for you", "disputes for you"),
    n(p.diagrams ?? 0, "diagram", "diagrams"),
  ]) {
    if (part) parts.push(part);
  }
  // Held writes never go out: a clause of their own, so "Published: …" lists only what reached GitHub.
  const held = p.held?.length ?? 0;
  return `${parts.length ? parts.join(", ") : "nothing"}${held ? ` — ${held} held back for you` : ""}`;
}

/**
 * The plan file's lines → steps; a line that doesn't parse is dropped (the
 * capture script wrote only checked ones). A session may record again — after
 * "Edit first", after your answer — so a step recorded twice counts once, and
 * of several reviews only the last stands: a run posts one review, and the
 * summary you are shown is that one.
 */
export function readPlanLines(text: string): PublishStep[] {
  const steps: PublishStep[] = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (seen.has(line.trim())) continue;
    seen.add(line.trim());
    try {
      const raw = JSON.parse(line) as { kind?: unknown };
      if (raw.kind === "review") {
        const p = parseReview({ ...(raw as object), commit_id: (raw as { commitId?: unknown }).commitId, comments: ((raw as { comments?: PlanComment[] }).comments ?? []).map(toWire) });
        if (p.ok) steps.push(p.value);
      } else if (raw.kind === "comment") {
        const r = raw as { comment?: PlanComment; commitId?: unknown };
        const p = r.comment ? parseFileComment({ ...toWire(r.comment), commit_id: r.commitId }) : null;
        if (p?.ok) steps.push(p.value);
      } else if (raw.kind === "reply") {
        const r = raw as { replyTo?: unknown; body?: unknown };
        if (typeof r.replyTo === "number" && Number.isInteger(r.replyTo) && r.replyTo > 0 && typeof r.body === "string" && r.body.length > 0) {
          steps.push({ kind: "reply", replyTo: r.replyTo, body: r.body });
        }
      } else if (raw.kind === "escalate") {
        const r = raw as { replyTo?: unknown; body?: unknown };
        if (typeof r.replyTo === "number" && Number.isInteger(r.replyTo) && r.replyTo > 0 && typeof r.body === "string" && r.body.length > 0) {
          steps.push({ kind: "escalate", replyTo: r.replyTo, body: r.body });
        }
      } else if (raw.kind === "resolve") {
        const r = raw as { threadId?: unknown };
        if (typeof r.threadId === "string" && /^PRRT_[A-Za-z0-9_-]{1,100}$/.test(r.threadId)) steps.push({ kind: "resolve", threadId: r.threadId });
      }
    } catch {
      // A torn last line from a killed session.
    }
  }
  const lastReview = steps.map((s) => s.kind).lastIndexOf("review");
  return steps.filter((s, i) => s.kind !== "review" || i === lastReview);
}

/** A comment back in the API's spelling, so a stored step re-checks through the same parser. */
function toWire(c: PlanComment): Record<string, unknown> {
  return commentBody(c, null);
}

/**
 * The commit ids a text mentions: 7 to 40 hex characters as a word, with at
 * least one digit and one letter — so "deadbeef" or "1234567" (a number) are
 * not taken for one. Lower case, each once, in order.
 */
export function mentionedShas(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<![0-9A-Za-z])[0-9a-fA-F]{7,40}(?![0-9A-Za-z])/g)) {
    const sha = m[0].toLowerCase();
    if (!/[0-9]/.test(sha) || !/[a-f]/.test(sha) || out.includes(sha)) continue;
    out.push(sha);
  }
  return out;
}

/**
 * The commits replies point at that are not the PR's: a mention matches a
 * commit of the PR when it is a prefix of its full id. A drive's replies
 * written in a session that went on ("fixed in 05e1f4e") name commits that
 * only reach the PR with a push — posted before it, they point at nothing.
 */
export function shasNotOnPr(replies: ReadonlyArray<{ body: string }>, prCommits: readonly string[]): string[] {
  const known = prCommits.map((c) => c.toLowerCase());
  const out: string[] = [];
  for (const r of replies) {
    for (const sha of mentionedShas(r.body)) {
      if (!known.some((c) => c.startsWith(sha)) && !out.includes(sha)) out.push(sha);
    }
  }
  return out;
}
