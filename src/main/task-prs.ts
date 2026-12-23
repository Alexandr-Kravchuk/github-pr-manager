/**
 * The poller's source of a task's other PRs (`shared/task-prs.ts`): the ones
 * that name a listed Jira key in their title, merged or not in your list. Like
 * Upsource it reads in the background and the poller takes `current()` as it
 * is, so a slow search never holds a snapshot back.
 *
 * Merged PRs rarely change, so one read serves `TASK_PRS_TTL_MS`. A new key, or
 * a listed PR that came or went (a merge moves it from a card to the merged
 * line), reads sooner, at most once per `TASK_PRS_MIN_GAP_MS`; so does a host
 * whose last read failed, which keeps the list it had. A rate-limited one waits
 * for the reset GitHub named instead.
 */
import { fetchTaskPrs, RateLimitedError } from "../shared/github";
import type { HostConfig, PullRequest, TaskPr } from "../shared/types";

export const TASK_PRS_TTL_MS = 10 * 60 * 1000;
export const TASK_PRS_MIN_GAP_MS = 60 * 1000;

export interface TaskPrSource {
  /** The PRs as last read, of the hosts and keys that are still listed. */
  current(hosts: readonly HostConfig[], prs: readonly PullRequest[]): TaskPr[];
  /** Starts a read on each of these hosts that is due one; the rest keep their last list. */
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
  /** By host URL: each host is read, and fails, on its own. */
  const slots = new Map<string, { list: TaskPr[]; readAt: number; readFor: string; notBefore: number; running: Promise<void> | null }>();

  return {
    current(hosts, prs) {
      const keys = new Set(keysOf(prs));
      return hosts.flatMap((h) => slots.get(h.graphqlUrl)?.list ?? []).filter((t) => keys.has(t.issueKey));
    },
    kick(hosts, prs) {
      const keys = keysOf(prs);
      if (keys.length === 0) return;
      const wanted = JSON.stringify([keys, prs.map((p) => p.id).sort()]);
      for (const host of hosts) {
        const orgs = orgsOf(host, prs);
        if (orgs.length === 0) continue;
        const slot = slots.get(host.graphqlUrl) ?? { list: [], readAt: -Infinity, readFor: "", notBefore: 0, running: null };
        slots.set(host.graphqlUrl, slot);
        if (slot.running || now() < slot.notBefore) continue;
        if (now() - slot.readAt < (wanted === slot.readFor ? TASK_PRS_TTL_MS : TASK_PRS_MIN_GAP_MS)) continue;
        slot.readAt = now();
        slot.running = (async () => {
          try {
            const list = await fetchFn(host, orgs, keys);
            // Only a read that worked serves the full TTL.
            slot.readFor = wanted;
            const changed = JSON.stringify(list) !== JSON.stringify(slot.list);
            slot.list = list;
            if (changed) deps.onUpdate?.();
          } catch (e) {
            slot.readFor = "";
            // No reset named (or an unreadable one): the usual minute.
            if (e instanceof RateLimitedError) slot.notBefore = Date.parse(e.resetAt) || 0;
            console.warn(`[task-prs] search failed for "${host.label}": ${(e as Error).message}`);
          } finally {
            slot.running = null;
          }
        })();
      }
    },
    async idle() {
      await Promise.all([...slots.values()].map((s) => s.running));
    },
  };
}
