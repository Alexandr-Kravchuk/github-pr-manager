// Where a review's inline comments go on the diff. A review comment says the
// line it names — a file line of the review's commit (`line`, with `side`
// RIGHT for a new line, LEFT for a removed one) — and the reviews API takes
// the place in the diff instead: `position`, counted from the first hunk
// header of the file's patch (the line just below that header is position 1;
// every later line and hunk header adds one — GitHub's documented rule, and
// what GHE did with a sent `line`: review 270856267 on
// creatio-playwright-tests PR 6516 put `line: 264` of an added file at
// position 264). The publish wrapper converts from the PR's own patch
// (`pulls/<n>/files`), refuses a line the diff does not show, and reads the
// posted comments back against what it asked for.
//
// Node-free, so it is unit-tested without the wrapper's gh calls.

import type { PlanComment } from "./agent-publish";

/** One file of a PR's diff as `pulls/<n>/files` gives it; `patch` is absent for a binary or a huge diff. */
export interface ChangedFile {
  filename: string;
  patch?: string;
}

/** A comment the wrapper will post: the file line it names and the diff position GitHub takes. */
export interface PlacedComment {
  path: string;
  body: string;
  line: number;
  side: "LEFT" | "RIGHT";
  position: number;
}

export type Placement = { ok: true; comments: PlacedComment[] } | { ok: false; errors: string[] };

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * The diff position of every commentable line of one file's patch: the new
 * line numbers of its added and context lines (`right`), the old ones of its
 * removed lines (`left`). GitHub puts a comment on a context line on the RIGHT
 * side with its new line number, so `context` maps such a line's old number to
 * its new one, for a LEFT comment that names it. A `\ No newline at end of
 * file` marker takes a position of its own and no line.
 */
export function patchPositions(patch: string): {
  right: Map<number, number>;
  left: Map<number, number>;
  context: Map<number, number>;
} {
  const right = new Map<number, number>();
  const left = new Map<number, number>();
  const context = new Map<number, number>();
  const lines = patch.split("\n");
  // The text after the last newline is no line of the patch.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  // The first hunk header is position 0, so the line below it is position 1.
  let position = -1;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of lines) {
    const h = HUNK.exec(line);
    if (h) {
      position++;
      oldLine = Number(h[1]);
      newLine = Number(h[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    position++;
    if (line.startsWith("+")) right.set(newLine++, position);
    else if (line.startsWith("-")) left.set(oldLine++, position);
    else if (line.startsWith("\\")) continue;
    else {
      context.set(oldLine++, newLine);
      right.set(newLine++, position);
    }
  }
  return { right, left, context };
}

/**
 * The review's comments as diff positions, or every reason one cannot be
 * placed (all of them, so one run names every bad comment). Refused: a comment
 * with no line, a multi-line range (`start_line`: the reviews API takes one
 * position per comment), a path the PR does not change, and a line outside the
 * diff's hunks — GitHub would otherwise anchor it on a neighbouring line.
 * `listCapped` is the file count where the file list stopped short of the PR's
 * end: a path not in it may still be changed, and the refusal says so.
 */
export function placeComments(
  comments: readonly PlanComment[],
  files: readonly ChangedFile[],
  opts: { listCapped?: number } = {},
): Placement {
  const patches = new Map<string, string | undefined>();
  for (const f of files) patches.set(f.filename, f.patch);
  const positions = new Map<string, ReturnType<typeof patchPositions>>();
  const errors: string[] = [];
  const out: PlacedComment[] = [];
  for (const c of comments) {
    const where = c.line !== undefined ? `${c.path}:${c.line}` : c.path;
    if (c.startLine !== undefined || c.startSide !== undefined) {
      errors.push(`${where}: a range (start_line) is not supported; comment on one line`);
      continue;
    }
    if (c.line === undefined || c.subjectType === "file") {
      errors.push(`${where}: a review comment needs a line`);
      continue;
    }
    if (!patches.has(c.path)) {
      errors.push(
        opts.listCapped !== undefined
          ? `${where}: ${c.path} is not among the first ${opts.listCapped.toLocaleString("en-US")} files GitHub lists for this PR; comment on a file within them`
          : `${where}: ${c.path} is not changed in this PR`,
      );
      continue;
    }
    const patch = patches.get(c.path);
    if (typeof patch !== "string") {
      errors.push(`${where}: GitHub sent no diff text for ${c.path}`);
      continue;
    }
    let map = positions.get(c.path);
    if (!map) {
      map = patchPositions(patch);
      positions.set(c.path, map);
    }
    let side = c.side ?? "RIGHT";
    let line = c.line;
    // An unchanged line is on the RIGHT side for GitHub, under its new number.
    const contextNew = side === "LEFT" ? map.context.get(line) : undefined;
    if (contextNew !== undefined) {
      side = "RIGHT";
      line = contextNew;
    }
    const position = (side === "LEFT" ? map.left : map.right).get(line);
    if (position === undefined) {
      errors.push(`${where} (${side}) is outside the diff: GitHub takes inline comments only on lines the PR changes or shows as context`);
      continue;
    }
    out.push({ path: c.path, body: c.body, line, side, position });
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, comments: out };
}

/** The review as the reviews API takes it: the comments by `position`, unsigned, bound to the commit. */
export function placedReviewPayload(
  event: string,
  body: string,
  commitId: string,
  placed: readonly PlacedComment[],
): Record<string, unknown> {
  return {
    event,
    body,
    commit_id: commitId,
    ...(placed.length > 0 ? { comments: placed.map((c) => ({ path: c.path, body: c.body, position: c.position })) } : {}),
  };
}

/** One comment as GitHub reads it back; only the fields the check uses. */
export interface LandedComment {
  path?: unknown;
  position?: unknown;
  line?: unknown;
  side?: unknown;
}

/**
 * What GitHub holds for the posted review against what was asked: each
 * requested comment must be there on its path at its position, and where
 * GitHub reports a line and side they must be the requested ones. Returns one
 * message per problem, each naming the comment; an empty list means it landed.
 */
export function checkLanded(expected: readonly PlacedComment[], landed: readonly LandedComment[]): string[] {
  const problems: string[] = [];
  if (landed.length !== expected.length) {
    problems.push(`GitHub holds ${landed.length} inline comment(s) on the review; ${expected.length} were requested`);
  }
  const used = new Set<number>();
  for (const e of expected) {
    const where = `${e.path}:${e.line} (${e.side})`;
    const i = landed.findIndex((l, k) => !used.has(k) && l.path === e.path && l.position === e.position);
    if (i < 0) {
      problems.push(`${where}: no comment landed on ${e.path} at position ${e.position}`);
      continue;
    }
    used.add(i);
    const l = landed[i];
    if (typeof l.line === "number" && l.line !== e.line) problems.push(`${where}: landed on line ${l.line}`);
    if (typeof l.side === "string" && l.side !== e.side) problems.push(`${where}: landed on side ${l.side}`);
  }
  return problems;
}
