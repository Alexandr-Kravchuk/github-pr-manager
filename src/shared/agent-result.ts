// What an agent run's final message means for the user, in the shape the
// Needs-you card shows: one sentence, the questions only the user can answer,
// and the findings worth their attention. Every session is asked to end with
// a fenced `prd-result` block holding that as JSON (`RESULT_RULE`); the app
// reads it here and keeps the rest of the message as the full report. A
// message without the block — an older run, a skill that ignored the rule —
// still gets a summary: its first real paragraph.
//
// Node-free (the renderer value-imports it for results stored before the
// block existed) and pure, so it is unit-tested without a session.

export type FindingSeverity = "blocker" | "major" | "minor" | "note";

export interface RunAsk {
  question: string;
  /** Short answers to pick from; empty for a free answer. */
  options: string[];
}

export interface RunFinding {
  severity: FindingSeverity;
  text: string;
  /** "path:line", or "" when it is about the PR as a whole. */
  where: string;
}

export interface RunResultCard {
  summary: string;
  /** Questions only YOU can answer — about your own PR. Never on a PR you review. */
  asks: RunAsk[];
  findings: RunFinding[];
  /**
   * Questions the PR raises for its author — a brief's, to carry into the
   * review it drafts. Shown, never answered by you: you are the reviewer.
   */
  authorQuestions: string[];
  /** Read from the session's own block, not guessed from its prose. */
  structured: boolean;
  /**
   * A review whose workflow deferred its event for the needs-check questions
   * (`deferredForQuestion`): its `asks` are yours as the reviewer, and the
   * session posts the event once you answered.
   */
  deferred?: true;
  /**
   * The block gave `findings` as a list and every entry was read with a known
   * severity and text. False when the list is missing or an entry was dropped
   * or had no severity this app knows; absent on a result stored before it.
   */
  findingsChecked?: boolean;
}

/** The scenarios of a PR you review: their questions are for the author, not for you. */
const REVIEWING: ReadonlySet<string> = new Set(["review", "rereview", "brief"]);

/** The rule every session gets: how to end its final message so the card can show it. */
export const RESULT_RULE =
  "Finish your final message with a block the app reads for the user's card: a fenced code block whose language is prd-result, holding one JSON object — " +
  '{"summary": one sentence (under 200 characters) on what you found or did and what it means for the user, ' +
  '"asks": the questions only the user can answer before this moves on, each {"question": one or two sentences, "options": up to 4 short answers, or [] for a free answer}, ' +
  '"findings": the issues worth the user\'s attention, most severe first, each {"severity": "blocker" | "major" | "minor" | "note", "text": one line, "where": "path:line" or ""}}. ' +
  "Use [] where there is nothing; keep the rest of your message above the block as usual. " +
  // Open in Claude resumes the session in a terminal, where the block is raw JSON and the card's buttons don't exist.
  "Each question in asks also goes in that message above the block, under a line that says it needs the user's answer, with its options.";

/**
 * The rule for a run's kind. On a PR the user reviews, the user is the
 * reviewer: the agent never asks them anything — a question for the author is
 * a comment in the review; a brief lists the author questions the review it
 * drafts will carry.
 */
export function resultRuleFor(scenario: string): string {
  if (!REVIEWING.has(scenario)) return RESULT_RULE;
  return (
    "Finish your final message with a block the app reads for the user's card: a fenced code block whose language is prd-result, holding one JSON object — " +
    '{"summary": one sentence (under 200 characters) on what the PR does and how it stands, ' +
    '"findings": the issues worth the reviewer\'s attention, most severe first, each {"severity": "blocker" | "major" | "minor" | "note", "text": one line, "where": "path:line" or ""}, ' +
    (scenario === "brief"
      ? '"authorQuestions": the questions this PR raises for its author, one sentence each — the review will ask them, '
      : "") +
    '"asks": []}. The user is the reviewer here: never ask them anything — a question for the author belongs in the review as a comment. ' +
    "Use [] where there is nothing; keep the rest of your message above the block as usual."
  );
}

const SEVERITIES: readonly FindingSeverity[] = ["blocker", "major", "minor", "note"];
const MAX = { summary: 300, asks: 5, question: 500, options: 4, option: 80, findings: 20, text: 300, where: 200 };

function clip(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const s = value.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Strips markdown down to the words: emphasis, code ticks, links, list and quote marks. */
function plain(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .replace(/^\s*(?:[-*+]|\d+\.|>)\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A summary for a message with no block: its first paragraph that is not a
 * heading, a rule or a code fence, without the markdown.
 */
export function summarizeOutput(text: string): string {
  let inFence = false;
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line.trim()) {
      if (current.length) paragraphs.push(current.join(" "));
      current = [];
      continue;
    }
    if (/^\s*#{1,6}\s/.test(line) || /^\s*([-*_])\1{2,}\s*$/.test(line) || /^\s*\|/.test(line)) continue;
    // A list item or a quote reads as its words: the marks go per line, before the lines join.
    current.push(line.trim().replace(/^(?:[-*+]|\d+\.|>)\s+/, ""));
  }
  if (current.length) paragraphs.push(current.join(" "));
  const first = paragraphs.map(plain).find((p) => p.length > 0) ?? "";
  return clip(first, 240);
}

/** The last fenced prd-result block of a message, and the message without it. */
function splitBlock(text: string): { json: string | null; body: string } {
  const re = /```prd-result[ \t]*\r?\n([\s\S]*?)\r?\n?```/g;
  let last: RegExpExecArray | null = null;
  for (let m = re.exec(text); m; m = re.exec(text)) last = m;
  if (!last) return { json: null, body: text.trim() };
  return { json: last[1], body: (text.slice(0, last.index) + text.slice(last.index + last[0].length)).trim() };
}

/**
 * Reads a run's final message. The block's values are held to their shapes and
 * lengths — it is the model's text, shown as text, never trusted further.
 */
export function parseRunResult(text: string, scenario?: string): { card: RunResultCard; body: string } {
  const { json, body } = splitBlock(text ?? "");
  let raw: Record<string, unknown> | null = null;
  if (json !== null) {
    try {
      const v = JSON.parse(json) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v)) raw = v as Record<string, unknown>;
    } catch {
      raw = null;
    }
  }
  if (!raw) return { card: { summary: summarizeOutput(body), asks: [], findings: [], authorQuestions: [], structured: false, findingsChecked: false }, body };
  const asks: RunAsk[] = (Array.isArray(raw.asks) ? raw.asks : [])
    .map((a): RunAsk | null => {
      if (!a || typeof a !== "object") return null;
      const o = a as Record<string, unknown>;
      const question = clip(o.question, MAX.question);
      if (!question) return null;
      const options = (Array.isArray(o.options) ? o.options : [])
        .map((x) => clip(x, MAX.option))
        .filter(Boolean)
        .slice(0, MAX.options);
      return { question, options };
    })
    .filter((a): a is RunAsk => a !== null)
    .slice(0, MAX.asks);
  const rawFindings: unknown[] = Array.isArray(raw.findings) ? raw.findings : [];
  const findingsChecked =
    Array.isArray(raw.findings) &&
    rawFindings.every((f) => {
      if (!f || typeof f !== "object") return false;
      const o = f as Record<string, unknown>;
      return typeof o.severity === "string" && (SEVERITIES as readonly string[]).includes(o.severity.toLowerCase()) && clip(o.text, MAX.text) !== "";
    });
  const findings: RunFinding[] = rawFindings
    .map((f): RunFinding | null => {
      if (!f || typeof f !== "object") return null;
      const o = f as Record<string, unknown>;
      const t = clip(o.text, MAX.text);
      if (!t) return null;
      const sev = typeof o.severity === "string" ? o.severity.toLowerCase() : "";
      return { severity: (SEVERITIES as readonly string[]).includes(sev) ? (sev as FindingSeverity) : "note", text: t, where: clip(o.where, MAX.where) };
    })
    .filter((f): f is RunFinding => f !== null)
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity))
    .slice(0, MAX.findings);
  const summary = clip(raw.summary, MAX.summary) || summarizeOutput(body);
  const authorQuestions = (Array.isArray(raw.authorQuestions) ? raw.authorQuestions : [])
    .map((q) => clip(q, MAX.question))
    .filter(Boolean)
    .slice(0, 8);
  // On a PR you review nothing is asked of you: a question the session asked
  // anyway is one for the author.
  const deferred = raw.deferred === true && asks.length > 0;
  if (deferred && scenario && REVIEWING.has(scenario)) {
    return { card: { summary, asks, findings, authorQuestions, structured: true, findingsChecked, deferred: true }, body };
  }
  if (scenario && REVIEWING.has(scenario)) {
    return { card: { summary, asks: [], findings, authorQuestions: [...authorQuestions, ...asks.map((a) => a.question)].slice(0, 8), structured: true, findingsChecked }, body };
  }
  return { card: { summary, asks, findings, authorQuestions, structured: true, findingsChecked }, body };
}

/** The card of an item: what main stored, else read from its output now (results from before the block). */
export function resultCard(item: { result?: RunResultCard; output?: string; scenario?: string }): RunResultCard | null {
  if (item.result) {
    // A result stored before the rule: asks on a PR you review are the author's.
    if (item.scenario && REVIEWING.has(item.scenario) && item.result.asks.length > 0 && !item.result.deferred) {
      return { ...item.result, asks: [], authorQuestions: [...(item.result.authorQuestions ?? []), ...item.result.asks.map((a) => a.question)] };
    }
    return { ...item.result, authorQuestions: item.result.authorQuestions ?? [] };
  }
  if (!item.output) return null;
  return parseRunResult(item.output, item.scenario).card;
}

/** What the session hears when you answer one of its questions from the card. */
export function answerMessage(answer: string, hasWrapper: boolean): string {
  return (
    `The user answered from the app: ${answer}\n\nCarry on from there and finish the task, ending with the prd-result block again.` +
    (hasWrapper ? " Whatever you recorded through the publish wrapper before is gone: record what should go out again — once." : "")
  );
}
