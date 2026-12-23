/**
 * The poller's source of a task's other PRs (`shared/task-prs.ts`): the ones
 * that name a listed Jira key in their title, merged or not in your list. Like
 * Upsource it reads in the background and the poller takes `current()` as it
 * is, so a slow search never holds a snapshot back.
 *
 * Merged PRs rarely change, so one read serves `TASK_PRS_TTL_MS`. A new key, or
 * a listed PR that came or went (a merge moves it from a card to the merged
 * line), reads sooner, at most once per `TASK_PRS_MIN_GAP_MS`.
 */
import { fetchTaskPrs } from "../shared/github";
import type { HostConfig, PullRequest, TaskPr } from "../shared/types";

export const TASK_PRS_TTL_MS = 10 * 60 * 1000;
export const TASK_PRS_MIN_GAP_MS = 60 * 1000;

export interface TaskPrSource {
  /** The PRs as last read, of the keys that are still listed. */
  current(prs: readonly PullRequest[]): TaskPr[];
  /** Starts a read when one is due for these hosts and PRs. */
  kick(hosts: readonly HostConfig[], prs: readonly PullRequest[]): void;
  /** Resolves once no read is running — for tests. */
  idle(): Promise<void>;
}

export interface TaskPrSourceDeps {
  /** Called when a read changed the list. */
  onUpdate?: () => void;
  fetchFn?: (host: HostConfig, orgs: string[], keys: string[]) => Promise<TaskPr[]>;
  now?: () => number;
}

const keysOf = (prs: readonly PullRequest[]) =>
  [...new Set(prs.map((p) => p.issueKey).filter((k): k is string => Boolean(k)))].sort();

/** The organizations to search on a host: those of its repositories and of the PRs it listed. */
function orgsOf(host: HostConfig, prs: readonly PullRequest[]): string[] {
  const repos = [
    ...(host.allRepos ? [] : host.repos),
    ...prs.filter((p) => !p.upsource && p.hostLabel === host.label).map((p) => p.repo),
  ];
  return [...new Set(repos.map((r) => r.split("/")[0]))].filter(Boolean).sort();
}

export function createTaskPrSource(deps: TaskPrSourceDeps = {}): TaskPrSource {
  const now = deps.now ?? Date.now;
  const fetchFn = deps.fetchFn ?? fetchTaskPrs;
  /** Per host URL, so one host's failed read keeps its last list. */
  const lists = new Map<string, TaskPr[]>();
  let readAt = -Infinity;
  let readFor = "";
  let running: Promise<void> | null = null;

  const read = async (hosts: readonly HostConfig[], prs: readonly PullRequest[], keys: string[]): Promise<void> => {
    const before = JSON.stringify([...lists]);
    for (const url of lists.keys()) if (!hosts.some((h) => h.graphqlUrl === url)) lists.delete(url);
    await Promise.all(
      hosts.map(async (host) => {
        const orgs = orgsOf(host, prs);
        if (orgs.length === 0) return;
        try {
          lists.set(host.graphqlUrl, await fetchFn(host, orgs, keys));
        } catch (e) {
          console.warn(`[task-prs] search failed for "${host.label}": ${(e as Error).message}`);
        }
      }),
    );
    if (JSON.stringify([...lists]) !== before) deps.onUpdate?.();
  };

  return {
    current(prs) {
      const keys = new Set(keysOf(prs));
      return [...lists.values()].flat().filter((t) => keys.has(t.issueKey));
    },
    kick(hosts, prs) {
      const keys = keysOf(prs);
      if (running || hosts.length === 0 || keys.length === 0) return;
      const wanted = JSON.stringify([hosts.map((h) => h.graphqlUrl), keys, prs.map((p) => p.id).sort()]);
      if (now() - readAt < (wanted === readFor ? TASK_PRS_TTL_MS : TASK_PRS_MIN_GAP_MS)) return;
      readAt = now();
      readFor = wanted;
      running = read(hosts, prs, keys).finally(() => {
        running = null;
      });
    },
    async idle() {
      while (running) await running;
    },
  };
}
