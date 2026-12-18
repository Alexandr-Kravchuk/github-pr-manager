// This compiled file is copied out of app.asar for the Codex parent to run with Node.
// Keep it standalone and use only Node built-ins.
import { readFileSync } from "node:fs";
import path from "node:path";

type ReviewTarget = { url: string; checkout: string | null };
type ReviewAssignment = { reviewInstructions: string; prs: ReviewTarget[] };

const reviewVerdicts = new Set(["APPROVE", "APPROVE_WITH_MINOR_ISSUES", "REQUEST_CHANGES"]);
const verdictOptions = [...reviewVerdicts].join(", ");
/** The verdict publication follows: the skill's strictVerdict, which a needs-check answer of the user's settles. */
const strictVerdicts = new Set(["approve", "needs-check", "request-changes"]);
const strictOptions = [...strictVerdicts].join(", ");

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function readJson(filename: string): unknown {
  return JSON.parse(readFileSync(path.join(__dirname, filename), "utf8"));
}

function readAssignment(): ReviewAssignment {
  const assignment = readJson("assignment.json");
  if (!object(assignment) || !nonempty(assignment.reviewInstructions) || !Array.isArray(assignment.prs) || !assignment.prs.length) {
    throw new Error("Expected reviewInstructions and a nonempty PR list in assignment.json.");
  }
  const urls = new Set<string>();
  const prs = assignment.prs.map((target: unknown) => {
    if (!object(target) || !nonempty(target.url) || (target.checkout !== null && !nonempty(target.checkout))) {
      throw new Error("Each assignment needs a PR URL and a checkout path or null.");
    }
    if (urls.has(target.url)) throw new Error(`Duplicate PR in assignment: ${target.url}`);
    urls.add(target.url);
    return { url: target.url, checkout: target.checkout };
  });
  return { reviewInstructions: assignment.reviewInstructions, prs };
}

function dispatch(assignment: ReviewAssignment, index: number) {
  const target = assignment.prs[index - 1];
  if (!target) throw new Error(`Use a dispatch index from 1 to ${assignment.prs.length}.`);
  const message = [
    `Assigned PR URL: ${target.url}`,
    `Assigned checkout: ${target.checkout === null ? "null" : target.checkout}`,
    target.checkout === null ? "Review through GitHub." : "Work from the assigned checkout and read its AGENTS.md.",
    "Review in read-only mode. Do not write to Jira or change repository files. Only you may submit the authorized review for this PR.",
    "Return one JSON object with url, sha (full reviewed head SHA), findings (array of all finding strings, empty if none), verdict, and exactly one of reviewUrl (formal GitHub review link) or chatOnlyReason. If you cannot establish a SHA, explain this in chat.",
    `Use one of these review verdicts: ${verdictOptions}. Use APPROVE_WITH_MINOR_ISSUES for the skill's "approve (minor issues)" verdict. The verdict describes the review decision independently of the GitHub publication event.`,
    `Also return strictVerdict, one of ${strictOptions}: the skill's own when it reports one; otherwise approve only with no Blocker and no Major of any confidence, request-changes with a Blocker or a Major not marked low-confidence, and needs-check for the rest. Return openQuestions, the questions the user must answer before any event is posted (an array; empty unless strictVerdict is needs-check or its event is not authorized), and chatOnlyReason for such a PR.`,
  ].join("\n") + "\n\n" + assignment.reviewInstructions;
  return { ...target, message };
}

function isReviewLink(reviewUrl: string, prUrl: string): boolean {
  try {
    const review = new URL(reviewUrl);
    const pr = new URL(prUrl);
    return review.origin === pr.origin && review.pathname === pr.pathname && /^#pullrequestreview-\d+$/.test(review.hash);
  } catch {
    return false;
  }
}

function reconcile({ prs }: ReviewAssignment, results: unknown) {
  if (!Array.isArray(results)) throw new Error("results.json must contain an array of PR results.");
  const expected = new Set(prs.map(({ url }) => url));
  const received = new Map<string, Record<string, unknown>>();
  for (const result of results) {
    if (!object(result) || !nonempty(result.url)) throw new Error("Each result needs its assigned PR URL.");
    const { url, sha, findings, verdict, strictVerdict, openQuestions, reviewUrl, chatOnlyReason } = result;
    if (!expected.has(url)) throw new Error(`Unexpected PR result: ${url}`);
    if (received.has(url)) throw new Error(`Duplicate PR result: ${url}`);
    if (typeof sha !== "string" || !/^[a-f0-9]{40}$/i.test(sha)) throw new Error(`Expected a full head SHA for ${url}`);
    if (!Array.isArray(findings) || !findings.every(nonempty)) throw new Error(`Expected a findings array for ${url}`);
    if (typeof verdict !== "string" || !reviewVerdicts.has(verdict)) {
      throw new Error(`Expected a verdict for ${url} from: ${verdictOptions}`);
    }
    if (typeof strictVerdict !== "string" || !strictVerdicts.has(strictVerdict)) {
      throw new Error(`Expected a strictVerdict for ${url} from: ${strictOptions}`);
    }
    if (!Array.isArray(openQuestions) || !openQuestions.every(nonempty)) throw new Error(`Expected an openQuestions array for ${url}`);
    if (strictVerdict === "needs-check" && reviewUrl === undefined && openQuestions.length === 0) {
      throw new Error(`A needs-check review of ${url} needs its openQuestions for the user`);
    }
    if (reviewUrl !== undefined) {
      if (chatOnlyReason !== undefined || !nonempty(reviewUrl) || !isReviewLink(reviewUrl, url)) {
        throw new Error(`Expected exactly one of reviewUrl or chatOnlyReason. The reviewUrl must link to a formal review of ${url}`);
      }
    } else if (!nonempty(chatOnlyReason)) {
      throw new Error(`Expected reviewUrl or chatOnlyReason for ${url}`);
    }
    received.set(url, result);
  }
  const missing = prs.filter(({ url }) => !received.has(url));
  if (missing.length) throw new Error(`Missing PR results: ${missing.map(({ url }) => url).join(", ")}`);
  return prs.map(({ url }) => received.get(url));
}

try {
  const [command, index] = process.argv.slice(2);
  const assignment = readAssignment();
  if (command === "dispatch") {
    console.log(JSON.stringify(dispatch(assignment, Number(index))));
  } else if (command === "reconcile") {
    console.log(JSON.stringify(reconcile(assignment, readJson("results.json"))));
  } else {
    throw new Error("Use dispatch <index> or reconcile.");
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
