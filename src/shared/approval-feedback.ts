// What an approval's text asks of the PR's author. GitHub has no state for
// "approved, with these points": the text is all there is, and a keyword list
// can't prove what prose means, so prose the app can't read counts as feedback
// until the author marks the review read (👀 on it). Two formats it can read
// by their structure, not their wording: the app's own approvals (one of the
// lines below, built and matched from one place, and nothing after it but a
// signature's length) and creatio-code-review's (its hidden marker — clean only
// on a positive sign that the review had no finding to list). Node-free:
// github.ts reads it, and main posts the app's lines from here.

import type { FeedbackPoint } from "./types";

/** The hidden line every creatio-code-review review carries (its marker and its meta line both start so). */
const CREATIO_REVIEW_MARKER = "<!-- creatio-code-review";

/**
 * The one-line approvals the app posts, by the commit they name. One source for
 * the writer (`main/agent/reapprove.ts`) and the reader (`APP_LINES` below): a
 * reworded line still reads as the app's own.
 */
export const APP_APPROVAL_LINES = {
  approved: (sha: string) => `Approved \`${sha.slice(0, 7)}\`: nothing blocking is left.`,
  approvedAgain: (sha: string) => `Approved again: nothing changed since my approval of \`${sha.slice(0, 7)}\`.`,
  reapproved: (sha: string) => `Re-approved: only the base branch changed since my approval at \`${sha.slice(0, 7)}\` — the PR's own changes are the same.`,
};

/** What an approval's text asks of the author. */
export interface ApprovalReading {
  /** There is something to read before merging. */
  feedback: boolean;
  /** The points it lists, each list item one — creatio-code-review's findings; empty for prose. */
  points: FeedbackPoint[];
  /** The text as GitHub shows it, cut short: no hidden comments. */
  excerpt: string;
  /**
   * A creatio-code-review approval whose every point is a Minor or a Nit: no
   * feedback that holds the merge, its points only notes to read beside it.
   */
  minorOnly?: boolean;
}

// A bot's bare yes counts too: "🤖 Approved automatically" carries no point — the bot's findings, if any, come as a review of their own (creatio-ui#4729).
const PLAIN = /^(?:lgtm|looks good(?: to me)?|approved|approve|(?:approved automatically|automatically approved|auto-approved)|thanks|thank you|good job|nice work|ship it|✅|👍)$/;
const SHA_SLOT = "\u0000";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The app's lines as patterns: each template with its commit as any short hash. */
const APP_LINES = Object.values(APP_APPROVAL_LINES).map(
  (line) => new RegExp(`^${escapeRe(line(SHA_SLOT)).split(escapeRe(SHA_SLOT)).join("[0-9a-f]{7}")}$`),
);
/** What may follow one of those lines: the agent's signature, nothing longer. */
const SIGNATURE_MAX = 300;
/** GitHub caps a review body at 65,536 characters; nothing past that is read. */
const BODY_MAX = 65_536;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/;
const SEVERITY = /\b(blocker|major|minor|nit)\b/i;
/** A point's leading label — "**Major (low confidence)**", "Minor:" — read off its text. */
const LEADING_LABEL = /^\*{0,2}(blocker|major|minor|nit)\b\s*(\([^)]*\))?\s*\*{0,2}\s*[:—–-]?\s*/i;
/** creatio-code-review's own words for an approval that still lists points. */
const CREATIO_HAS_POINTS = /approve \(minor issues\)|low-confidence major/i;
/** A Major it let through at low confidence: a point to read before merging, whatever its list says. */
const CREATIO_LOW_MAJOR = /low-confidence major/i;
/**
 * …and for one with none. A positive sign, never a default. Two spellings:
 * "approve (no findings)", and since creatio-development 1.7.239
 * "**Decision: approve.** No finding." — the sentence right after the decision.
 */
const CREATIO_NO_FINDINGS = /approve \(no findings\)|\bdecision:\s*approve\.\*{0,2}\s+no findings?\b/i;
/**
 * The meta line, written by the workflow's code, not its model: a whole hidden
 * comment at the start of a line (a quote inside a sentence does not count).
 * `[^<>]*` keeps one pass linear on a comment that never closes.
 */
const CREATIO_META = /^<!-- creatio-code-review:meta ([^<>]*)-->/m;
type StrictVerdict = "approve" | "needs-check" | "request-changes";

/** The meta line's pairs, split in code; an unknown key or a pair that is not `key=value` is skipped. */
function creatioMeta(raw: string): Map<string, string> {
  const m = CREATIO_META.exec(raw.length > BODY_MAX ? raw.slice(0, BODY_MAX) : raw);
  const out = new Map<string, string>();
  for (const pair of m?.[1]?.split(/\s+/) ?? []) {
    const eq = pair.indexOf("=");
    if (eq > 0) out.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return out;
}

/** The review's own `strictVerdict` (creatio-development 1.7.254+), or null for an older review. */
function strictVerdictOf(meta: Map<string, string>): StrictVerdict | null {
  const v = meta.get("strictverdict");
  return v === "approve" || v === "needs-check" || v === "request-changes" ? v : null;
}
const EXCERPT_MAX = 280;
const POINT_MAX = 220;
const POINTS_MAX = 10;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const oneLine = (s: string) => clip(s.replace(/\s+/g, " ").trim(), EXCERPT_MAX);

/**
 * The text a reader sees: hidden comments out — an unclosed one hides the rest,
 * as GitHub renders it. A folded `<details>` section stays: GitHub shows its
 * `<summary>`, and the fold may hold the very points the reviewer wants read.
 * One pass with indexOf, so text a reviewer writes can't make it slow.
 */
function visible(body: string): string {
  const text = body.length > BODY_MAX ? body.slice(0, BODY_MAX) : body;
  let out = "";
  let at = 0;
  for (;;) {
    const open = text.indexOf("<!--", at);
    if (open < 0) return (out + text.slice(at)).trim();
    out += text.slice(at, open);
    const close = text.indexOf("-->", open + 4);
    if (close < 0) return out.trim();
    at = close + 3;
  }
}

const REVIEW_NOTES_OPEN = /<details>\s*<summary>\s*review notes\s*<\/summary>/iy;

/**
 * creatio-code-review's folded "Review notes": how the review ran ("Proven
 * light re-review: Jira … skipped", "Suppressed by review policy: 2 …"), not
 * a word on the code — its items are no points. One indexOf pass, like the
 * comment stripping: a body full of unclosed folds can't make it slow. A fold
 * left open keeps the rest of the text, so its items still count.
 */
function withoutReviewNotes(text: string): string {
  let out = "";
  let at = 0;
  for (let open = text.indexOf("<details>", at); open !== -1; open = text.indexOf("<details>", at)) {
    REVIEW_NOTES_OPEN.lastIndex = open;
    if (!REVIEW_NOTES_OPEN.test(text)) {
      out += text.slice(at, open + 9);
      at = open + 9;
      continue;
    }
    const close = text.indexOf("</details>", REVIEW_NOTES_OPEN.lastIndex);
    if (close === -1) break;
    out += text.slice(at, open);
    at = close + 10;
  }
  return out + text.slice(at);
}

/** The `path:line` an item leads with — `<code>…</code>` or backticks, one word with a `/` or a `.` in it — and the separator after it. */
const LEADING_WHERE = /^(?:<code>([^<\s]{1,300})<\/code>|`([^`\s]{1,300})`)\s*[:—–-]?\s*/i;

/** Takes a leading `path:line` off a point's text, before it is clipped: a long path would eat the text's room. */
function takeWhere(text: string): { where?: string; text: string } {
  const m = LEADING_WHERE.exec(text);
  const where = m?.[1] ?? m?.[2];
  if (!m || !where || !/[/\\.]/.test(where)) return { text };
  return { where, text: text.slice(m[0].length) };
}

/** A list item as a point: its severity when it names one, else a note — never dropped. */
function point(line: string): FeedbackPoint {
  const text = line.replace(/\s+/g, " ").trim();
  const m = SEVERITY.exec(text);
  if (!m) {
    const t = takeWhere(text);
    return { severity: "note", text: clip(t.text.replace(/\*\*/g, ""), POINT_MAX), ...(t.where ? { where: t.where } : {}) };
  }
  const label = LEADING_LABEL.exec(text);
  const t = takeWhere(label ? text.slice(label[0].length) : text);
  const rest = `${label?.[2] ? `${label[2].slice(1, -1)} — ` : ""}${t.text}`;
  // A Nit is the lightest point: it reads as a Minor.
  const sev = m[1].toLowerCase() === "nit" ? "minor" : m[1].toLowerCase();
  return { severity: sev as FeedbackPoint["severity"], text: clip(rest.replace(/\*\*/g, "").trim(), POINT_MAX), ...(t.where ? { where: t.where } : {}) };
}

/** A piece of a reviewer's text as the card shows it: plain, code or bold. */
export interface InlinePart {
  text: string;
  code?: true;
  bold?: true;
}

const DROPPED_TAG = /<\/?(code|b|strong|em|i|details|summary|br|p)\s*\/?>/iy;
const BLOCK_TAGS = new Set(["details", "summary", "br", "p"]);
const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#39;": "'" };
const decode = (s: string) => s.replace(/&(?:lt|gt|amp|quot|#39);/g, (e) => ENTITIES[e]);

/**
 * A reviewer's markdown as parts the renderer turns into elements — never HTML:
 * `<code>…</code>` and backticks are code, `**…**` bold, a few known tags
 * (`<details>`, `<summary>`, `<b>`…) dropped, every other character plain
 * text. Excerpts and points are clipped, so a marker left unclosed is normal:
 * it is dropped and its text kept. Each close is searched once per marker kind
 * (a marker with no close is never searched again), so text a reviewer writes
 * can't make it slow.
 */
export function inlineParts(source: string): InlinePart[] {
  const s = source;
  const lower = s.toLowerCase();
  const parts: InlinePart[] = [];
  const add = (text: string, flags: { code?: true; bold?: true } = {}) => {
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last && last.code === flags.code && last.bold === flags.bold) last.text += text;
    else parts.push({ text, ...flags });
  };
  // Where the next close of each marker is, from the last search: -1 means none is left.
  const seen = new Map<string, number>();
  const closeOf = (marker: string, from: number): number => {
    const known = seen.get(marker);
    if (known !== undefined && (known === -1 || known >= from)) return known;
    const at = (marker === "</code>" ? lower : s).indexOf(marker, from);
    seen.set(marker, at);
    return at;
  };
  let plain = "";
  const flush = () => {
    // A dropped tag leaves a space: two in a row read as one.
    add(decode(plain.replace(/\s{2,}/g, " ")));
    plain = "";
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "<" && lower.startsWith("<code>", i)) {
      const close = closeOf("</code>", i + 6);
      flush();
      if (close !== -1) {
        add(decode(s.slice(i + 6, close)), { code: true });
        i = close + 7;
      } else i += 6;
      continue;
    }
    if (c === "`") {
      const close = closeOf("`", i + 1);
      flush();
      if (close !== -1) {
        add(decode(s.slice(i + 1, close)), { code: true });
        i = close + 1;
      } else i += 1;
      continue;
    }
    if (c === "*" && s[i + 1] === "*") {
      const close = closeOf("**", i + 2);
      flush();
      if (close !== -1) {
        // No `**` inside, so one level deep: code within bold stays code.
        for (const p of inlineParts(s.slice(i + 2, close))) add(p.text, p.code ? { code: true } : { bold: true });
        i = close + 2;
      } else i += 2;
      continue;
    }
    if (c === "<") {
      DROPPED_TAG.lastIndex = i;
      const tag = DROPPED_TAG.exec(s);
      if (tag) {
        if (BLOCK_TAGS.has(tag[1].toLowerCase()) && !/\s$/.test(plain)) plain += " ";
        i += tag[0].length;
        continue;
      }
    }
    plain += c;
    i += 1;
  }
  flush();
  return parts;
}

/** A `path:line` cut to its file name and line, for a card's narrow column; the full one goes in its tooltip. */
export function shortWhere(where: string): string {
  const cut = Math.max(where.lastIndexOf("/"), where.lastIndexOf("\\"));
  return cut >= 0 && cut < where.length - 1 ? where.slice(cut + 1) : where;
}

/**
 * Reads an approval's text: nothing for the author (a plain yes, the app's own
 * approval, a creatio-code-review approval that shows it had no finding) or
 * feedback to read, with its list items as points. Anything else is feedback:
 * the safe side, since the author can always mark it read.
 */
export function readApproval(body: string | undefined): ApprovalReading {
  const raw = body ?? "";
  const shown = visible(raw);
  const excerpt = oneLine(shown);
  const plain = shown.toLowerCase().replace(/^[\s🤖✅👍]+/u, "").replace(/[.!✅👍]+$/u, "").trim();
  if (plain === "" || PLAIN.test(plain)) return { feedback: false, points: [], excerpt };
  // The app's own: its one line first, then no more than a signature — a reviewer's words added to it are prose again.
  const [first = "", ...rest] = shown.split(/\r?\n/);
  if (APP_LINES.some((re) => re.test(first.trim())) && rest.join("\n").trim().length <= SIGNATURE_MAX) {
    return { feedback: false, points: [], excerpt };
  }
  if (raw.includes(CREATIO_REVIEW_MARKER)) {
    // Its findings go out as list items, but nothing makes an item name its
    // severity: every list item is a point, folded ones too. Clean only with no
    // item at all and a sign of no finding. Since creatio-development 1.7.254
    // the meta line carries the review's own strictVerdict, which decides;
    // before it, a lenient round (`mode=lenient`) or its own "no findings".
    // Its folded "Review notes" say how the review ran, so they are no items —
    // nor its words: "1 low-confidence Major(s) dismissed by the verifier"
    // there is a Major it did NOT raise (creatio-ui#4729).
    const said = withoutReviewNotes(shown);
    const points = said
      .split(/\r?\n/)
      .map((l) => LIST_ITEM.exec(l)?.[1] ?? null)
      .filter((t): t is string => t !== null)
      .map(point)
      .slice(0, POINTS_MAX);
    const meta = creatioMeta(raw);
    const verdict = strictVerdictOf(meta);
    if (verdict) {
      // The review's own verdict (ENG-110648): "approve" means no Blocker and
      // no Major of any confidence, so any points it lists are Minors and Nits
      // — notes beside Merge; any other verdict holds a point to read first.
      if (verdict !== "approve") return { feedback: true, points, excerpt };
      return points.length === 0 ? { feedback: false, points, excerpt } : { feedback: false, points, excerpt, minorOnly: true };
    }
    // A review from a plugin before 1.7.254 has no strictverdict: its words are all there is.
    const lenient = meta.get("mode") === "lenient";
    const clean = points.length === 0 && !CREATIO_HAS_POINTS.test(said) && (lenient || CREATIO_NO_FINDINGS.test(said));
    if (clean) return { feedback: false, points, excerpt };
    // Only Minors and Nits — every point names one, and no low-confidence
    // Major rode along: the reviewer approved, nothing holds the merge. The
    // points stay, shown beside Merge as notes (`reviewNotes`).
    const minorOnly = points.length > 0 && points.every((p) => p.severity === "minor") && !CREATIO_LOW_MAJOR.test(said);
    return minorOnly ? { feedback: false, points, excerpt, minorOnly } : { feedback: true, points, excerpt };
  }
  return { feedback: true, points: [], excerpt };
}

/**
 * Only plain approvals are safe to read as "nothing for the author"; unknown
 * prose is kept for the author to read — see `readApproval`. Author EYES on that
 * specific review, after its last edit, clears it (`github.ts`); another user's
 * reaction never counts. Pushes, author replies and re-requests alone do not.
 */
export function approvalBodyNeedsAttention(body: string | undefined): boolean {
  return readApproval(body).feedback;
}
