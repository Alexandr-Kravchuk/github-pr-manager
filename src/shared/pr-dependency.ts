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

/** More references than this in one description are ignored — it is a list, not a merge order. */
export const MAX_DEPENDENCIES = 5;

const KEYWORD =
  /\b(?:merged?\s+(?:it\s+|this(?:\s+PR)?\s+)?(?:only\s+)?after|depends\s+on|dependent\s+on|blocked\s+by|waits\s+for)\b/i;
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
  const add = (repo: string, number: number) => {
    if (!Number.isSafeInteger(number) || number <= 0) return;
    const key = `${repo.toLowerCase()}#${number}`;
    if (key === `${own.repo.toLowerCase()}#${own.number}` || found.has(key)) return;
    found.set(key, { repo, number, url: `${own.origin}/${repo}/pull/${number}` });
  };

  for (const line of stripNonProse(body)) {
    let rest = line;
    for (let m = KEYWORD.exec(rest); m; m = KEYWORD.exec(rest)) {
      const before = rest.slice(0, m.index);
      let sentence = rest.slice(m.index + m[0].length);
      const end = SENTENCE_END.exec(sentence);
      if (end) sentence = sentence.slice(0, end.index);
      rest = rest.slice(m.index + m[0].length);
      if (NEGATION.test(before.replace(/[*_]+/g, " ").trimEnd() + " ")) continue;

      let withoutUrls = sentence;
      for (const u of sentence.matchAll(PR_URL)) {
        if (u[1].toLowerCase() === own.host) add(`${u[2]}/${u[3]}`, Number(u[4]));
        withoutUrls = withoutUrls.replace(u[0], " ");
      }
      // Any other link's address is not prose either (a Jira link's `#` anchors, say).
      withoutUrls = withoutUrls.replace(/\]\([^)\s]*\)/g, "]");
      for (const r of withoutUrls.matchAll(REPO_REF)) add(r[1], Number(r[2]));
      const withoutRepoRefs = withoutUrls.replace(REPO_REF, " ");
      for (const b of withoutRepoRefs.matchAll(BARE_REF)) add(own.repo, Number(b[1]));
    }
  }
  return [...found.values()].slice(0, MAX_DEPENDENCIES);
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
