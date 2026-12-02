import { restBaseUrl } from "./github";
import type { HostConfig, PullRequest, ReadinessState, ReviewReadiness } from "./types";

type Target = Pick<PullRequest, "repo" | "number" | "url" | "headOid">;
type Host = Pick<HostConfig, "graphqlUrl" | "token">;
type Check = ReviewReadiness["ci"]["checks"][number];

interface RawReview {
  id?: number;
  state?: string;
  commit_id?: string | null;
  is_copilot_code_review?: boolean;
  user?: { login?: string } | null;
}

interface RawRun {
  name: string;
  status: string;
  conclusion?: string | null;
  head_sha?: string;
  app?: { slug?: string } | null;
}

interface RawStatus { context: string; state: string }

export function inaccessibleReadiness(sha: string | null, detail: string): ReviewReadiness {
  return { sha, copilot: { state: "inaccessible", detail }, ci: { state: "inaccessible", detail, checks: [] } };
}

const isCopilot = (login?: string) => /^copilot-pull-request-reviewer(?:\[bot\])?$/i.test(login ?? "");
const isCopilotRun = (run: RawRun) => isCopilot(run.app?.slug)
  || (run.app?.slug === "github-actions" && run.name === "copilot-pull-request-reviewer");

function runState(run: RawRun): ReadinessState {
  if (run.status !== "completed") return run.status ? "pending" : "inaccessible";
  switch (run.conclusion) {
    case "success": return "passed";
    case "failure": case "timed_out": case "action_required": case "startup_failure": return "failed";
    case "cancelled": return "canceled";
    case "skipped": return "skipped";
    case "neutral": case "stale": return "neutral";
    default: return "inaccessible";
  }
}

function statusState(state: string): ReadinessState {
  switch (state) {
    case "success": return "passed";
    case "error": case "failure": return "failed";
    case "pending": case "expected": return "pending";
    default: return "inaccessible";
  }
}

function ciReadiness(runs: PromiseSettledResult<RawRun[]>, statuses: PromiseSettledResult<RawStatus[]>): ReviewReadiness["ci"] {
  const checks: Check[] = runs.status === "fulfilled" ? runs.value.filter((run) => !isCopilotRun(run)).map((run) => ({ name: run.name, state: runState(run) })) : [];
  if (statuses.status === "fulfilled") {
    const seen = new Set<string>();
    // The status endpoint lists the newest result first. A retry replaces an
    // older result for the same context.
    for (const status of statuses.value) {
      if (seen.has(status.context)) continue;
      seen.add(status.context);
      checks.push({ name: status.context, state: statusState(status.state) });
    }
  }
  const unavailable = [runs.status === "rejected" ? "check runs" : "", statuses.status === "rejected" ? "commit statuses" : ""].filter(Boolean);
  if (unavailable.length) return { state: "inaccessible", detail: `Could not verify ${unavailable.join(" or ")} for this SHA.`, checks };
  const states = new Set(checks.map(({ state }) => state));
  const priority: ReadinessState[] = ["inaccessible", "failed", "pending", "canceled", "passed", "neutral", "skipped"];
  return { state: priority.find((state) => states.has(state)) ?? "absent", checks };
}

function copilotReadiness(
  pr: Target,
  reviews: PromiseSettledResult<RawReview[]>,
  runs: PromiseSettledResult<RawRun[]>,
  requested: boolean,
): ReviewReadiness["copilot"] {
  const copilot = reviews.status === "fulfilled" ? reviews.value.filter((review) =>
    review.is_copilot_code_review ?? isCopilot(review.user?.login)) : [];
  const current = [...copilot].reverse().find((review) => review.commit_id?.toLowerCase() === pr.headOid?.toLowerCase());
  switch (current?.state?.toUpperCase()) {
    case "PENDING": return { state: "pending" };
    case "COMMENTED": case "APPROVED": case "CHANGES_REQUESTED":
      return { state: "completed", reviewUrl: current?.id ? `${pr.url}#pullrequestreview-${current.id}` : undefined };
    case "DISMISSED": return { state: "neutral", detail: "Copilot’s review on this SHA was dismissed." };
  }
  const copilotStates = new Set(runs.status === "fulfilled" ? runs.value.filter(isCopilotRun).map(runState) : []);
  const runOutcome = (["pending", "failed", "canceled", "skipped", "neutral"] as const).find((state) => copilotStates.has(state));
  if (runOutcome) return { state: runOutcome, detail: "Reported by Copilot’s check run on this SHA." };
  if (reviews.status === "rejected" || runs.status === "rejected") {
    return { state: "inaccessible", detail: "Could not verify Copilot reviews and check runs for this SHA." };
  }
  if (requested) return { state: "inaccessible", detail: "GitHub lists a Copilot review request without a commit SHA." };
  if (current || copilotStates.size || copilot.some((review) => !review.commit_id)) {
    return { state: "inaccessible", detail: "GitHub returned Copilot activity without a verifiable review outcome on this SHA." };
  }
  return { state: "absent", detail: "No Copilot review or check run was found on this SHA." };
}

/** On-demand, read-only evidence independent of review and merge policy. */
export async function fetchReviewReadiness(host: Host, pr: Target, fetcher = fetch): Promise<ReviewReadiness> {
  const sha = pr.headOid;
  if (!sha || !/^[a-f0-9]{40}$/i.test(sha)) return inaccessibleReadiness(null, "The dashboard has no verified head SHA.");
  const repo = `${restBaseUrl(host.graphqlUrl)}/repos/${pr.repo.split("/").map(encodeURIComponent).join("/")}`;
  const pull = `${repo}/pulls/${pr.number}`;
  const commit = `${repo}/commits/${sha}`;
  const options = {
    method: "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${host.token}`, Accept: "application/vnd.github+json", "User-Agent": "github-pr-manager" },
  } as const;
  async function get<T>(url: string): Promise<{ data: T; more: boolean }> {
    const res = await fetcher(url, options);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { data: await res.json() as T, more: /;\s*rel="next"/.test(res.headers.get("link") ?? "") };
  }
  async function pages<T>(url: string, unwrap: (data: unknown) => unknown = (data) => data): Promise<T[]> {
    const items: T[] = [];
    const separator = url.includes("?") ? "&" : "?";
    for (let page = 1; page <= 20; page++) {
      const { data, more } = await get(`${url}${separator}per_page=100&page=${page}`);
      const rows = unwrap(data);
      if (!Array.isArray(rows)) throw new Error("GitHub returned an incomplete response.");
      items.push(...rows);
      if (!more) return items;
    }
    throw new Error("GitHub results exceeded the readiness pagination limit.");
  }
  let live: { head?: { sha?: string }; requested_reviewers?: Array<{ login?: string }> };
  try {
    live = (await get<typeof live>(pull)).data;
    if (!live?.head?.sha) return inaccessibleReadiness(sha, "GitHub did not provide a current head SHA.");
    if (live.head.sha.toLowerCase() !== sha.toLowerCase()) {
      return inaccessibleReadiness(sha, "The PR head changed. Refresh the dashboard to check the new SHA.");
    }
  } catch {
    return inaccessibleReadiness(sha, "Could not verify the current PR head on GitHub.");
  }
  const [reviews, runs, statuses] = await Promise.allSettled([
    pages<RawReview>(`${pull}/reviews`),
    pages<RawRun>(`${commit}/check-runs?filter=latest`, (data) => (data as { check_runs?: unknown })?.check_runs).then((rows) => {
      if (rows.some((row) => row.head_sha?.toLowerCase() !== sha.toLowerCase() || !row.name)) throw new Error("Unverified check run.");
      return rows;
    }),
    pages<RawStatus>(`${commit}/statuses`),
  ]);
  return {
    sha,
    copilot: copilotReadiness(pr, reviews, runs, live.requested_reviewers?.some(({ login }) => isCopilot(login)) ?? false),
    ci: ciReadiness(runs, statuses),
  };
}
