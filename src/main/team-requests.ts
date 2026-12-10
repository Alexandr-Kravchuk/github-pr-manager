import fs from "node:fs";
import path from "node:path";
import type { TeamRequestMemory } from "../shared/github";

/**
 * The team review requests the poller remembers past GitHub's own, per host
 * (`graphqlUrl`) — `userData/team-requests.json`. GitHub drops a team's
 * request once any member reviews, so without this a PR asked of your team
 * left the dashboard as soon as a teammate started on it, and a restart must
 * not forget the ones already seen. Best-effort: a missing or broken file is
 * an empty memory, a failed write is logged and tried again next change.
 */
export type TeamRequestStore = Record<string, TeamRequestMemory>;

export function loadTeamRequests(file: string): TeamRequestStore {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  return parseTeamRequests(raw);
}

/** Only well-formed entries survive: a string id → `{ teams: string[], seenAt: string }`. */
export function parseTeamRequests(raw: unknown): TeamRequestStore {
  const hosts = (raw as { hosts?: unknown } | null)?.hosts;
  if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) return {};
  const out: TeamRequestStore = {};
  for (const [url, memory] of Object.entries(hosts as Record<string, unknown>)) {
    if (!memory || typeof memory !== "object" || Array.isArray(memory)) continue;
    const kept: TeamRequestMemory = {};
    for (const [id, entry] of Object.entries(memory as Record<string, unknown>)) {
      const e = entry as { teams?: unknown; seenAt?: unknown } | null;
      if (!e || typeof e.seenAt !== "string" || !Array.isArray(e.teams)) continue;
      const teams = e.teams.filter((t): t is string => typeof t === "string" && t.length > 0);
      if (teams.length > 0) kept[id] = { teams, seenAt: e.seenAt };
    }
    out[url] = kept;
  }
  return out;
}

/** Written to a temporary file and renamed over the old one, so a crash mid-write keeps the last good file. */
export function saveTeamRequests(file: string, store: TeamRequestStore): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, hosts: store }), "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
