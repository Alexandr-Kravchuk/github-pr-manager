/**
 * Merge-order dependencies written in a PR's description: "Merge after #4620",
 * "Depends on owner/repo#12", "Blocked by https://host/owner/repo/pull/7".
 * GitHub knows nothing of them — it calls such a PR CLEAN and the dashboard
 * called it "Ready to merge" while its own description said not yet.
 *
 * Node-free (no `node:` imports): pure text in, references out. Whether a
 * referenced PR is still open is decided in `github.ts`, which reads it.
 *
 * The signal may only take "ready to merge" away, so a false positive hides a
 * ready PR: comments, code and negated sentences ("no longer depends on #3")
 * are skipped, and only a PR reference in the same sentence as the keyword
 * counts. Line by line, no nested quantifiers: the body is anyone's text.
 */

/** A PR another one waits for, on the same host. `repo` is `owner/name`. */
export interface PrRef {
  repo: string;
  number: number;
  url: string;
}

/** What the dashboard read of a PR another one waits for, for its preview: it may be merged, or on nobody's list. */
export interface BlockerPr extends PrRef {
  id: string;
  title: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  author: string | null;
  headRefName: string;
}

/** More references than this in one description are ignored — it is a list, not a merge order. */
export const MAX_DEPENDENCIES = 5;

const KEYWORD =
  /\b(?:merged?\s+(?:it\s+|this(?:\s+PR)?\s+)?(?:only\s+)?after|depends\s+on|dependent\s+on|blocked\s+by|waits\s+for|do(?:\s+not|n['’]t)\s+merge\s+(?:(?:this|it)\s+(?:PR\s+)?)?(?:before|until|till|unless))\b/i;
const NEGATION = /\b(?:no\s+longer|not|n't|never|no)\s*$/i;
/** The end of the keyword's sentence: a stop followed by optional emphasis and a space or the line's end. */
const SENTENCE_END = /[.;!?][*_]*(?:\s|$)/;
const PR_URL = /https?:\/\/([^\s/)\]]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g;
const REPO_REF = /(?<![\w/.-])([\w.-]+\/[\w.-]+)#(\d+)\b/g;
const BARE_REF = /(?<![\w/#&])#(\d+)\b/g;

/** Host and `owner/repo` of a PR's own URL, or null for one that is not a PR URL. */
function ownPlace(prUrl: string): { origin: string; host: string; repo: string; number: number } | null {
  const m = /^(https?:\/\/([^/]+))\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(prUrl);
  return m ? { origin: m[1], host: m[2].toLowerCase(), repo: m[3], number: Number(m[4]) } : null;
}

const refKey = (ref: Pick<PrRef, "repo" | "number">) => `${ref.repo.toLowerCase()}#${ref.number}`;

/** The PRs a sentence names, without the PR itself: URLs on its own host, `owner/repo#N`, a bare `#N` of its own repository. */
function refsIn(sentence: string, own: NonNullable<ReturnType<typeof ownPlace>>): PrRef[] {
  const found = new Map<string, PrRef>();
  const add = (repo: string, number: number) => {
    if (!Number.isSafeInteger(number) || number <= 0) return;
    const ref = { repo, number, url: `${own.origin}/${repo}/pull/${number}` };
    if (refKey(ref) !== refKey(own) && !found.has(refKey(ref))) found.set(refKey(ref), ref);
  };
  let withoutUrls = sentence;
  for (const u of sentence.matchAll(PR_URL)) {
    if (u[1].toLowerCase() === own.host) add(`${u[2]}/${u[3]}`, Number(u[4]));
    withoutUrls = withoutUrls.replace(u[0], " ");
  }
  // Any other link's address is not prose either (a Jira link's `#` anchors, say).
  withoutUrls = withoutUrls.replace(/\]\([^)\s]*\)/g, "]");
  for (const r of withoutUrls.matchAll(REPO_REF)) add(r[1], Number(r[2]));
  for (const b of withoutUrls.replace(REPO_REF, " ").matchAll(BARE_REF)) add(own.repo, Number(b[1]));
  return [...found.values()];
}

/** The description without HTML comments, fenced code and inline code. */
function stripNonProse(body: string): string[] {
  let text = body;
  // indexOf, not a regex: an unclosed comment must not scan the rest again per start.
  for (let at = text.indexOf("<!--"); at >= 0; at = text.indexOf("<!--", at)) {
    const end = text.indexOf("-->", at + 4);
    text = end < 0 ? text.slice(0, at) : text.slice(0, at) + text.slice(end + 3);
  }
  const lines: string[] = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) lines.push(line.replace(/`[^`]*`/g, ""));
  }
  return lines;
}

/**
 * Every PR this description says to merge first, at most `MAX_DEPENDENCIES`,
 * without duplicates and without the PR itself. Only references on the PR's
 * own host count; a bare `#N` is a PR of the same repository (it may turn out
 * to be an issue — the reader then lets it go).
 */
export function parseDependencies(body: string | null | undefined, prUrl: string): PrRef[] {
  if (!body) return [];
  const own = ownPlace(prUrl);
  if (!own) return [];
  const found = new Map<string, PrRef>();

  for (const line of stripNonProse(body)) {
    let rest = line;
    for (let m = KEYWORD.exec(rest); m; m = KEYWORD.exec(rest)) {
      const before = rest.slice(0, m.index);
      let sentence = rest.slice(m.index + m[0].length);
      const end = SENTENCE_END.exec(sentence);
      if (end) sentence = sentence.slice(0, end.index);
      rest = rest.slice(m.index + m[0].length);
      // "Do not merge until #5 is out of QA" is a hold (`parseMergeHold`), not an order that #5's merge lifts.
      if (/^do/i.test(m[0]) && !namesOnlyPrs(linksAs(sentence, "address"))) continue;
      if (NEGATION.test(before.replace(/[*_]+/g, " ").trimEnd() + " ")) continue;

      for (const ref of refsIn(sentence, own)) found.set(refKey(ref), ref);
    }
  }
  return [...found.values()].slice(0, MAX_DEPENDENCIES);
}

/** Longest hold sentence kept: it is a pill and a tooltip, not the description. */
const MAX_HOLD_CHARS = 200;
/**
 * "Do not merge [this] before/until …", or the bare order. The object may only
 * be this PR: "do not merge duplicate rows" is about code. Group 1 is the
 * condition; group 2 what follows a colon or a dash ("yet: the run merges it").
 */
const HOLD = /^(?:please\s+)?(?:do\s+not|don['’]t|must\s+not\s+be|not\s+to\s+be)\s+merged?(?:\s+or\s+release)?(?:\s+(?:this|it|the)(?:\s+(?:one|PR|pull\s+request))?(?=\W|$))?(?:\s+(?:yet|first|now))?\s*(?:[,(]?\s*((?:before|until|till|unless|without|while|as\s+long\s+as)\b.*)|[:—–-]\s*(.+))?$/i;
/** What may be left of a hold that only names PRs, once the references are out. */
const ONLY_PRS = /^(?:\W|\b(?:before|until|till|unless|is|are|has|have|been|gets?|merged|merges?|lands?|landed|first|and|or|the|PRs?|yet)\b)*$/i;

/** Markdown links as their text — or, a PR's link, as its address: "[the fix](…/pull/5)" names #5 only there. */
function linksAs(text: string, as: "text" | "address"): string {
  return text.replace(/!?\[([^\]]*)\]\(([^)\s]*)\)/g, (_all, label: string, url: string) =>
    as === "address" && /\/pull\/\d+/.test(url) ? ` ${url} ` : label,
  );
}

/** One description line without emphasis, quote or list marks; its links stay. */
function plainLine(line: string): string {
  return line
    .replace(/^[\s>]*(?:[-*+]\s+(?:\[ \]\s+)?|#{1,6}\s+)?/, "")
    .replace(/\*+|__+/g, "")
    .trim();
}

/** A hold in the description's words, and the PRs its sentence names — what there is to open. */
export interface MergeHoldText {
  text: string;
  prs: PrRef[];
}

/**
 * The description's own "Do not merge … before/until …", without its opening
 * words ("before the release is out", ": the run merges it itself"); "" for a bare "Do not merge"; null when
 * it says no such thing. Nothing can tell when such a condition is met, so the
 * hold stands until the author edits the description.
 *
 * Only an order at the start of a sentence counts — "we do not merge …", a
 * ticked task or a struck-out line is none. A hold that names nothing but PRs
 * ("until #12 is merged") is a merge order, which `parseDependencies` reads and
 * which lifts by itself.
 */
export function parseMergeHold(body: string | null | undefined, prUrl: string): MergeHoldText | null {
  if (!body) return null;
  const own = ownPlace(prUrl);
  const lines = stripNonProse(body);
  for (let i = 0; i < lines.length; i++) {
    if (!/\bmerged?\b/i.test(lines[i])) continue;
    // A sentence may be wrapped: take the lines up to the paragraph's end, a few at most.
    let text = plainLine(lines[i]);
    for (let j = i + 1; j < lines.length && j <= i + 3; j++) {
      if (/^[\s>]*(?:$|[-*+]\s|#{1,6}\s|\d+[.)]\s|\|)/.test(lines[j])) break;
      text += ` ${plainLine(lines[j])}`;
    }
    for (const sentence of text.split(/(?<=[.!?;])\s+/)) {
      const m = holdIn(linksAs(sentence, "text"));
      if (!m) continue;
      const condition = holdIn(linksAs(sentence, "address"))?.[1];
      if (condition && namesOnlyPrs(condition)) continue;
      const reason = m[2] ? `: ${m[2].trim()}` : (m[1] ?? "").trim();
      return {
        text: reason.length > MAX_HOLD_CHARS ? `${reason.slice(0, MAX_HOLD_CHARS - 1).trimEnd()}…` : reason,
        prs: own ? refsIn(linksAs(sentence, "address"), own).slice(0, MAX_DEPENDENCIES) : [],
      };
    }
  }
  return null;
}

/** The sentence read as a hold, without a label or a sign in front of it: "⚠️ Warning: do not merge …". */
function holdIn(sentence: string): RegExpExecArray | null {
  const order = sentence.replace(/^[^\p{L}\p{N}~[]+/u, "").replace(/^(?:(?:warning|important|note|caution|attention|draft)\b\W*)+/i, "");
  return HOLD.exec(order.trim().replace(/[.!;]+$/, "").trim());
}

function namesOnlyPrs(reason: string): boolean {
  const rest = reason.replace(PR_URL, " ").replace(REPO_REF, " ").replace(BARE_REF, " ");
  return rest !== reason && ONLY_PRS.test(rest);
}

/** "Do not merge before the release is out" — the hold in the PR's own words. */
export function mergeHoldLabel(hold: string): string {
  return !hold ? "Do not merge" : hold.startsWith(":") ? `Do not merge${hold}` : `Do not merge ${hold}`;
}

/** "#4620", or "owner/repo#12" for another repository. */
export function refLabel(ref: PrRef, ownRepo: string): string {
  return ref.repo.toLowerCase() === ownRepo.toLowerCase() ? `#${ref.number}` : `${ref.repo}#${ref.number}`;
}

/**
 * "#4620", "#4620 and #4621", in the PR's own words for the card, the tile,
 * the Board and the agent. Empty when it waits for none.
 */
export function waitsForLabel(pr: { repo: string; waitsForPrs?: readonly PrRef[] }): string {
  const refs = (pr.waitsForPrs ?? []).map((r) => refLabel(r, pr.repo));
  return refs.length <= 1 ? (refs[0] ?? "") : `${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}`;
}

const RELEASE_OF = /([\w.-]+)\s+release\b(?!\s+(?:notes|branch|candidate))/gi;
const NO_NAME = /^(?:an?|the|this|that|its|next|new|first|or|and|with|to|before|after|until)$/i;

/**
 * The hold in a few words, for a pill: "Needs a new clio release" when it waits
 * for a product's release — the one it names, else the repository of the PR to
 * be released, "Do not merge yet" for an explanation. Any other condition is the hold in its own words (`mergeHoldLabel`).
 */
export function mergeHoldSummary(pr: { mergeHold: string | null; mergeHoldPrs?: readonly PrRef[] }): string {
  const hold = pr.mergeHold ?? "";
  // After a colon comes an explanation, not a condition ("yet: the SDLC run merges this PR itself").
  if (hold.startsWith(":")) return "Do not merge yet";
  if (/^(?:before|until|till|unless|without)\b/i.test(hold)) {
    const condition = hold.split(": ")[0];
    const named = [...condition.matchAll(RELEASE_OF)].map((m) => m[1]).find((name) => !NO_NAME.test(name));
    const ref = pr.mergeHoldPrs?.[0];
    const product = named ?? (ref && /\breleased?\b(?!\s+(?:notes|branch|candidate))/i.test(condition) ? ref.repo.split("/")[1] : null);
    if (product) return `Needs a new ${product} release`;
  }
  return mergeHoldLabel(hold);
}

/** What holds a PR back by its description, as links: the merge order's open PRs, then the ones a hold names. */
export function blockerRefs(pr: { waitsForPrs?: readonly PrRef[]; mergeHoldPrs?: readonly PrRef[] }): PrRef[] {
  const all = [...(pr.waitsForPrs ?? []), ...(pr.mergeHoldPrs ?? [])];
  return all.filter((ref, i) => all.findIndex((r) => refKey(r) === refKey(ref)) === i);
}

/** The one a single link opens: the first not known to be merged or closed, else the first. */
export function firstBlocker(refs: readonly PrRef[], known: readonly BlockerPr[] = []): PrRef | null {
  return refs.find((ref) => (known.find((k) => refKey(k) === refKey(ref))?.state ?? "OPEN") === "OPEN") ?? refs[0] ?? null;
}
