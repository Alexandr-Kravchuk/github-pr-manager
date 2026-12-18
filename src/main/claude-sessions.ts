import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { JIRA_KEY_RE, normalizeRemote, shellQuote, type GroupLaunchKind } from "../shared/claude-launch";
import { agentTraffic, claudeDesktopSessionUrl, focusTtyScript, promptLinks, prUrlKey } from "../shared/claude-sessions";
import type { ClaudeSessionInfo, ClaudeTerminal, FocusClaudeSessionResult } from "../shared/types";
import { expandHome, parseRemoteUrls } from "./claude-launch";
import { openTerminalWith } from "./terminal";

// The Claude Code sessions running on this machine, read from the files Claude
// Code itself keeps: `<config>/sessions/<pid>.json` — one per live process,
// with its status, folder and, for a Claude Desktop session, the Desktop's id —
// and the session's transcript, for the PR links the user sent it. Matching
// them to PRs is `shared/claude-sessions.ts`.

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Desktop's id for a Code session; it goes into a `claude://` link, so nothing else passes. */
const HOST_SESSION_ID_RE = /^local_[0-9a-zA-Z-]{1,100}$/;
/** Transcripts are read in pieces this size, so a long one never sits in memory whole. */
const CHUNK_BYTES = 4 * 1024 * 1024;
/** A line longer than this is dropped unread rather than buffered without end. */
const MAX_LINE_BYTES = 32 * 1024 * 1024;

/** Claude Code's config folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeConfigDir(env: Record<string, string | undefined> = process.env): string {
  return env.CLAUDE_CONFIG_DIR ? expandHome(env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), ".claude");
}

/** One registry file, checked: what this module uses of it. */
export interface RegistryEntry {
  pid: number;
  sessionId: string;
  cwd: string;
  /** "interactive", or "bg" for a session the `claude` session list runs in its own pty. */
  kind: string;
  entrypoint: string;
  hostSessionId?: string;
  name: string;
  status: ClaudeSessionInfo["status"];
  waitingFor?: string;
}

/** A registry file's JSON, or null when it isn't one this module can use. */
export function parseRegistryEntry(raw: unknown): RegistryEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid <= 0) return null;
  if (typeof r.sessionId !== "string" || !SESSION_ID_RE.test(r.sessionId)) return null;
  if (typeof r.cwd !== "string" || r.cwd.length === 0) return null;
  // A spare is a process Claude Code starts ahead of the next session — no
  // session runs in it yet, but its folder could still match a PR's branch.
  if (r.spare === true) return null;
  const entry: RegistryEntry = {
    pid: r.pid,
    sessionId: r.sessionId,
    cwd: r.cwd,
    kind: typeof r.kind === "string" ? r.kind : "interactive",
    entrypoint: typeof r.entrypoint === "string" ? r.entrypoint : "",
    name: typeof r.name === "string" && r.name.trim() ? r.name.trim() : path.basename(r.cwd),
    status: r.status === "busy" || r.status === "waiting" ? r.status : "idle",
  };
  if (typeof r.hostSessionId === "string" && HOST_SESSION_ID_RE.test(r.hostSessionId)) {
    entry.hostSessionId = r.hostSessionId;
  }
  if (entry.status === "waiting" && typeof r.waitingFor === "string" && r.waitingFor) {
    entry.waitingFor = r.waitingFor;
  }
  return entry;
}

/**
 * What "switch to it" can open for this session. A `bg` session keeps running
 * after its terminal closes: it lives in a pty of Claude Code's own daemon, so
 * no terminal tab has its tty.
 */
export function sessionWhere(
  entry: Pick<RegistryEntry, "kind" | "entrypoint" | "hostSessionId">,
): ClaudeSessionInfo["where"] {
  if (entry.entrypoint === "claude-desktop" && entry.hostSessionId) return "desktop";
  if (entry.entrypoint === "cli" && entry.kind !== "bg") return "terminal";
  return "background";
}

/**
 * Whether the process is alive. Claude Code deletes its registry file on exit,
 * but a crashed or killed one leaves the file behind.
 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, it just isn't ours to signal.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The transcript folder Claude Code names after a working folder. */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * The branch checked out in `cwd` and its repository's remote URLs. Walks up
 * to the enclosing checkout; a linked worktree's `.git` is a file pointing at
 * its git dir, whose `commondir` leads to the config with the remotes.
 */
export function gitInfo(cwd: string): { branch: string | null; remotes: string[] } {
  const read = (p: string): string => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch {
      return "";
    }
  };
  let dir = path.resolve(cwd);
  for (;;) {
    const dotGit = path.join(dir, ".git");
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(dotGit);
    } catch {
      stat = null;
    }
    if (stat) {
      let gitDir = dotGit;
      if (stat.isFile()) {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(read(dotGit));
        if (!m) return { branch: null, remotes: [] };
        gitDir = path.resolve(dir, m[1]);
      }
      const common = read(path.join(gitDir, "commondir")).trim();
      const commonDir = common ? path.resolve(gitDir, common) : gitDir;
      const head = /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(read(path.join(gitDir, "HEAD")));
      return { branch: head ? head[1] : null, remotes: parseRemoteUrls(read(path.join(commonDir, "config"))) };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { branch: null, remotes: [] };
    dir = parent;
  }
}

/** How far a session's transcript has been read, and the PR links found so far. */
interface TranscriptState {
  file: string | null;
  offset: number;
  carry: Buffer;
  prKeys: Set<string>;
  /** The group launches its prompts named, by `kind:key`. */
  groups: Map<string, { kind: GroupLaunchKind; key: string }>;
  /** A routine's subagents still working, by tool-use id: the PR each was started for. */
  agents: Map<string, string>;
  /** Subagent calls that ended — a launch line read again after its end stays ended. */
  endedAgents: Set<string>;
  /** Whether it was last read as a routine's transcript. */
  routine: boolean;
}

/** Reads what was appended to the transcript since the last scan. */
async function readTranscript(state: TranscriptState, routine: boolean): Promise<void> {
  if (!state.file) return;
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(state.file, "r");
  } catch {
    return;
  }
  try {
    const { size } = await handle.stat();
    if (size < state.offset) {
      // Rewritten from the start — read it again.
      state.offset = 0;
      state.carry = Buffer.alloc(0);
      state.prKeys.clear();
      state.groups.clear();
      state.agents.clear();
      state.endedAgents.clear();
    }
    while (state.offset < size) {
      const buf = Buffer.alloc(Math.min(CHUNK_BYTES, size - state.offset));
      const { bytesRead } = await handle.read(buf, 0, buf.length, state.offset);
      if (bytesRead <= 0) break;
      state.offset += bytesRead;
      // Split on the last newline in bytes, so a character cut by the chunk
      // edge is decoded whole on the next pass.
      const data = state.carry.length ? Buffer.concat([state.carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const end = data.lastIndexOf(0x0a);
      if (end < 0) {
        state.carry = data.length > MAX_LINE_BYTES ? Buffer.alloc(0) : Buffer.from(data);
        continue;
      }
      state.carry = Buffer.from(data.subarray(end + 1));
      for (const line of data.toString("utf8", 0, end).split("\n")) {
        const links = promptLinks(line);
        for (const key of links.prKeys) state.prKeys.add(key);
        if (links.group) state.groups.set(`${links.group.kind}:${links.group.key}`, links.group);
        if (!routine) continue;
        const traffic = agentTraffic(line);
        for (const id of traffic.ended) {
          state.endedAgents.add(id);
          state.agents.delete(id);
        }
        for (const a of traffic.launched) if (!state.endedAgents.has(a.id)) state.agents.set(a.id, a.prKey);
      }
    }
  } finally {
    await handle.close();
  }
}

/** Where the session's transcript is: under its folder's name, else found by its id. */
function findTranscript(projectsDir: string, entry: RegistryEntry): string | null {
  const name = `${entry.sessionId}.jsonl`;
  const direct = path.join(projectsDir, projectDirName(entry.cwd), name);
  if (fs.existsSync(direct)) return direct;
  // Claude Code shortens very long folder names; look the file up instead.
  let dirs: string[];
  try {
    dirs = fs.readdirSync(projectsDir);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const p = path.join(projectsDir, d, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** Claude Desktop's data folder, which keeps a record of every Code session it has. */
export function claudeDesktopDir(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string {
  if (platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "Claude");
  if (platform === "win32") return path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Claude");
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "Claude");
}

/** One Desktop session record (`claude-code-sessions/<account>/<org>/local_….json`), checked. */
export interface DesktopRecord {
  /** Desktop's id, `local_…` — what its link opens. */
  sessionId: string;
  /** Claude Code's session id inside it, when Desktop recorded one. */
  cliSessionId: string | null;
  title: string;
  isArchived: boolean;
  /** A run of a scheduled task (a routine) — it touches many PRs at once. */
  scheduled: boolean;
  /** The PRs Desktop bound to the session — the ones it opened or worked on. */
  prKeys: string[];
  lastActivityAt: number;
  /** Desktop holds a question for the user (`hasStandingAsk`). */
  asksUser: boolean;
}

/** What a session waits for when its question is Desktop's standing ask. */
export const STANDING_ASK_WAITS_FOR = "its question";

/**
 * Whether Desktop holds a question for the user: the question and buttons a
 * turn ended with (the "next step" box). Claude Code's registry calls such a
 * session idle — its turn is over — so Desktop's `standingAsk` is the only
 * place it shows. Read from live records (2026-12-18): it was on exactly the
 * sessions Desktop's sidebar marked "needs input", and missing from answered
 * ones that kept `turnWrapUp.asksUser`. A user message after it counts as the
 * answer too, in case Desktop leaves it behind.
 */
function hasStandingAsk(r: Record<string, unknown>): boolean {
  const ask = r.standingAsk;
  if (typeof ask !== "object" || ask === null) return false;
  const at = (ask as Record<string, unknown>).at;
  if (typeof at !== "number" || !Number.isFinite(at)) return false;
  return !(typeof r.latestUserFrameAt === "number" && r.latestUserFrameAt > at);
}

/** A Desktop session record's JSON, or null when it isn't one this module can use. */
export function parseDesktopRecord(raw: unknown): DesktopRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.sessionId !== "string" || !HOST_SESSION_ID_RE.test(r.sessionId)) return null;
  const prKeys = new Set<string>();
  if (Array.isArray(r.prs)) {
    for (const pr of r.prs) {
      const url = typeof pr === "object" && pr !== null ? (pr as Record<string, unknown>).url : null;
      const key = typeof url === "string" ? prUrlKey(url) : null;
      if (key) prKeys.add(key);
    }
  }
  return {
    sessionId: r.sessionId,
    cliSessionId: typeof r.cliSessionId === "string" && SESSION_ID_RE.test(r.cliSessionId) ? r.cliSessionId : null,
    title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : r.sessionId,
    isArchived: r.isArchived === true,
    scheduled: typeof r.scheduledTaskId === "string" && r.scheduledTaskId.length > 0,
    prKeys: [...prKeys].sort(),
    lastActivityAt: typeof r.lastActivityAt === "number" ? r.lastActivityAt : 0,
    asksUser: hasStandingAsk(r),
  };
}

/** Only records written within this window are read: thousands of old ones pile up. */
const DESKTOP_RECENT_MS = 14 * 24 * 60 * 60 * 1000;
/** How often the whole folder is listed again; between listings only known records are checked. */
const DESKTOP_LIST_EVERY_MS = 60_000;

async function statOrNull(p: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(p);
  } catch {
    return null;
  }
}

async function readdirOrEmpty(p: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(p);
  } catch {
    return [];
  }
}

/**
 * Claude Desktop's session records, re-read only when a file changed. Desktop
 * pauses an idle session — stops its process to stay under its cap of live
 * ones, or when memory runs low — without archiving it, so a session with no
 * process can still be one click away; these records are how it is found.
 */
function createDesktopStore(dir: string, now: () => number) {
  const root = path.join(dir, "claude-code-sessions");
  /** Every record file at the last listing: Desktop id → path and mtime. */
  let known = new Map<string, { path: string; mtimeMs: number }>();
  let orgDirs: string[] = [];
  let listedAt = -Infinity;
  const cache = new Map<string, { mtimeMs: number; record: DesktopRecord | null }>();

  async function list(t: number): Promise<void> {
    const next = new Map<string, { path: string; mtimeMs: number }>();
    const dirs: string[] = [];
    for (const account of await readdirOrEmpty(root)) {
      for (const org of await readdirOrEmpty(path.join(root, account))) dirs.push(path.join(root, account, org));
    }
    for (const d of dirs) {
      const names = (await readdirOrEmpty(d)).filter((f) => f.startsWith("local_") && f.endsWith(".json"));
      const stats = await Promise.all(names.map((f) => statOrNull(path.join(d, f))));
      names.forEach((f, i) => {
        const st = stats[i];
        if (st && t - st.mtimeMs < DESKTOP_RECENT_MS) next.set(f.slice(0, -".json".length), { path: path.join(d, f), mtimeMs: st.mtimeMs });
      });
    }
    known = next;
    orgDirs = dirs;
    listedAt = t;
    for (const id of [...cache.keys()]) if (!known.has(id)) cache.delete(id);
  }

  return {
    /** The recent records, plus the record of every live Desktop session in `liveIds`. */
    async refresh(liveIds: ReadonlySet<string>): Promise<DesktopRecord[]> {
      const t = now();
      const listed = t - listedAt >= DESKTOP_LIST_EVERY_MS;
      if (listed) await list(t);
      // A session started since the last listing is live already — look its file up by name.
      for (const id of liveIds) {
        if (known.has(id)) continue;
        for (const d of orgDirs) {
          const p = path.join(d, `${id}.json`);
          const st = await statOrNull(p);
          if (st) {
            known.set(id, { path: p, mtimeMs: st.mtimeMs });
            break;
          }
        }
      }
      const records: DesktopRecord[] = [];
      for (const [id, file] of known) {
        const cached = cache.get(id);
        // An archived or scheduled record is shown by nothing; the next listing re-checks it.
        const settled = cached?.record && (cached.record.isArchived || cached.record.scheduled) && !liveIds.has(id);
        let mtimeMs = file.mtimeMs;
        if (!listed && !settled) {
          const st = await statOrNull(file.path);
          if (!st) {
            known.delete(id);
            cache.delete(id);
            continue;
          }
          mtimeMs = st.mtimeMs;
        }
        let record = cached?.record ?? null;
        if (!cached || cached.mtimeMs !== mtimeMs) {
          try {
            record = parseDesktopRecord(JSON.parse(await fs.promises.readFile(file.path, "utf8")));
            cache.set(id, { mtimeMs, record });
          } catch {
            // Caught mid-write — keep what was read before and try again next scan.
          }
        }
        if (record) records.push(record);
      }
      return records;
    },
  };
}

function execText(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 10_000 }, (err, out) => (err ? reject(err) : resolve(String(out).trim())));
  });
}

async function tmuxPane(tty: string, run: typeof execText) {
  const panes = await run("tmux", ["list-panes", "-a", "-F", "#{pane_tty} #{pane_id} #{session_id}"]).catch(() => "");
  const sessions = new Set<string>();
  let target: { pane: string; session: string } | undefined;
  for (const line of panes.split("\n")) {
    const [device, id, session] = line.split(" ");
    if (device !== tty || !/^%\d+$/.test(id) || !/^\$\d+$/.test(session)) continue;
    target ??= { pane: id, session };
    sessions.add(session);
  }
  if (!target) return null;

  const clients = await run("tmux", [
    "list-clients", "-F", "#{client_tty} #{session_id} #{client_control_mode} #{client_activity}",
  ]).catch(() => null);
  if (clients === null) return null;
  const candidates = clients.split("\n").flatMap((line) => {
    const [device, session, control, activity] = line.split(" ");
    return /^\/dev\/[\w/.-]+$/.test(device) && control === "0" && sessions.has(session)
      ? [{ device, session, activity: Number(activity) || 0 }]
      : [];
  });
  candidates.sort((a, b) => b.activity - a.activity);
  return { ...target, clients: candidates };
}

/**
 * Scans the running sessions; keeps how far each transcript was read, so a
 * scan reads only what the sessions wrote since the previous one.
 */
export function createClaudeSessionScanner(
  opts: {
    configDir?: string;
    desktopDir?: string;
    isAlive?: (pid: number) => boolean;
    now?: () => number;
    /**
     * Where the group sessions seen are kept across app runs (a function, so
     * main can ask Electron for its userData folder only once a scan runs).
     * Without it they live for this app run only.
     */
    groupsFile?: () => string;
  } = {},
) {
  const alive = opts.isAlive ?? isAlive;
  const transcripts = new Map<string, TranscriptState>();
  const desktop = createDesktopStore(opts.desktopDir ?? claudeDesktopDir(), opts.now ?? Date.now);
  let entries = new Map<string, RegistryEntry>();
  /** Paused Desktop sessions of the last scan: session id → Desktop's id. */
  let paused = new Map<string, string>();
  /**
   * The group launches of every group session seen running, by session id. A
   * transcript's state goes when its process does, but Desktop pauses an idle
   * session — and a finished overview is idle — so without this a paused one
   * would leave its group heading. Kept in `groupsFile` too: after a restart a
   * paused group session would otherwise be listed by the PRs Desktop bound to
   * it, holding every card of its group for as long as Desktop keeps it.
   */
  let groupsSeen: Map<string, Array<{ kind: GroupLaunchKind; key: string }>> | null = null;
  let groupsJson = "";
  function loadGroupsSeen(): Map<string, Array<{ kind: GroupLaunchKind; key: string }>> {
    if (groupsSeen) return groupsSeen;
    groupsSeen = new Map();
    try {
      const raw: unknown = opts.groupsFile ? JSON.parse(fs.readFileSync(opts.groupsFile(), "utf8")) : null;
      if (raw && typeof raw === "object") {
        for (const [id, list] of Object.entries(raw as Record<string, unknown>)) {
          if (!SESSION_ID_RE.test(id) || !Array.isArray(list)) continue;
          const groups = list.filter(
            (g): g is { kind: GroupLaunchKind; key: string } =>
              !!g &&
              typeof g === "object" &&
              (g.kind === "explain" || g.kind === "review") &&
              typeof g.key === "string" &&
              JIRA_KEY_RE.test(g.key),
          );
          if (groups.length > 0) groupsSeen.set(id, groups);
        }
      }
    } catch {
      // Missing or unreadable — start empty; the next save rewrites it.
    }
    groupsJson = JSON.stringify(Object.fromEntries(groupsSeen));
    return groupsSeen;
  }
  /** Writes `groupsSeen` when it changed, keeping only sessions that still exist. */
  function saveGroupsSeen(seen: Map<string, unknown>, keep: Set<string>): void {
    for (const id of [...seen.keys()]) if (!keep.has(id)) seen.delete(id);
    const json = JSON.stringify(Object.fromEntries(seen));
    if (json === groupsJson || !opts.groupsFile) return;
    groupsJson = json;
    try {
      fs.writeFileSync(opts.groupsFile(), json);
    } catch {
      // Best effort: the heading still works for this app run.
    }
  }
  let inFlight: Promise<ClaudeSessionInfo[]> | null = null;

  async function scanOnce(): Promise<ClaudeSessionInfo[]> {
    const seen = loadGroupsSeen();
    const configDir = opts.configDir ?? claudeConfigDir();
    const registryDir = path.join(configDir, "sessions");
    let files: string[];
    try {
      files = (await fs.promises.readdir(registryDir)).filter((f) => f.endsWith(".json"));
    } catch {
      files = [];
    }
    const live = new Map<string, RegistryEntry>();
    for (const f of files) {
      let entry: RegistryEntry | null;
      try {
        entry = parseRegistryEntry(JSON.parse(await fs.promises.readFile(path.join(registryDir, f), "utf8")));
      } catch {
        // Being rewritten right now, or not JSON — the next scan reads it again.
        continue;
      }
      if (entry && alive(entry.pid)) live.set(entry.sessionId, entry);
    }
    entries = live;
    for (const id of [...transcripts.keys()]) if (!live.has(id)) transcripts.delete(id);

    const liveHosts = new Set<string>();
    for (const e of live.values()) if (e.hostSessionId) liveHosts.add(e.hostSessionId);
    let records: DesktopRecord[] = [];
    try {
      records = await desktop.refresh(liveHosts);
    } catch {
      // Desktop not installed, or its folder unreadable — live sessions still show.
    }
    const byHost = new Map(records.map((r) => [r.sessionId, r]));

    const projectsDir = path.join(configDir, "projects");
    const sessions: ClaudeSessionInfo[] = [];
    for (const entry of live.values()) {
      const record = entry.hostSessionId ? byHost.get(entry.hostSessionId) : undefined;
      // Archiving stops the process; this skips the seconds before it is gone.
      if (record?.isArchived) continue;
      let state = transcripts.get(entry.sessionId);
      if (!state) {
        state = {
          file: null,
          offset: 0,
          carry: Buffer.alloc(0),
          prKeys: new Set(),
          groups: new Map(),
          agents: new Map(),
          endedAgents: new Set(),
          routine: false,
        };
        transcripts.set(entry.sessionId, state);
      }
      // A new session writes its transcript only after the first prompt.
      if (!state.file) state.file = findTranscript(projectsDir, entry);
      const routine = record?.scheduled === true;
      // Read from the start once a session turns out to be a routine, since
      // its earlier lines were read without looking at its subagents.
      if (routine && !state.routine) {
        state.offset = 0;
        state.carry = Buffer.alloc(0);
      }
      state.routine = routine;
      await readTranscript(state, routine);
      const git = gitInfo(entry.cwd);
      if (state.groups.size > 0) seen.set(entry.sessionId, [...state.groups.values()]);
      const groups = seen.get(entry.sessionId);
      // A routine's run touches many PRs; it counts by what it was sent and by
      // the PRs its subagents work on right now.
      // A group session holds none of the PRs it lists, whatever Desktop bound.
      const desktopPrs = record && !record.scheduled && !groups ? record.prKeys : [];
      // A turn that ended with a question is idle to Claude Code, waiting to Desktop.
      const asks = entry.status === "idle" && record?.asksUser === true;
      const info: ClaudeSessionInfo = {
        id: entry.sessionId,
        name: record?.title ?? entry.name,
        status: asks ? "waiting" : entry.status,
        where: sessionWhere(entry),
        prKeys: [...new Set([...state.prKeys, ...desktopPrs, ...state.agents.values()])].sort(),
        repoKeys: [...new Set(git.remotes.map(normalizeRemote).filter((k): k is string => k !== null))].sort(),
        branch: git.branch,
      };
      if (groups) info.groups = groups;
      if (entry.waitingFor) info.waitingFor = entry.waitingFor;
      if (asks) info.waitingFor = STANDING_ASK_WAITS_FOR;
      if (routine) {
        info.routine = true;
        // The run waits idle for its background subagents; for their PRs it works.
        if (state.agents.size > 0 && info.status === "idle") info.status = "busy";
      }
      sessions.push(info);
    }

    // Paused: in Desktop, not archived, no process. Matched by the PRs Desktop
    // bound to them only — their folder is often a shared checkout whose
    // branch has moved on since, so a branch match would be a guess — or, for
    // an overview seen running earlier, by its group key.
    const nextPaused = new Map<string, string>();
    for (const r of records) {
      if (r.isArchived || r.scheduled || liveHosts.has(r.sessionId)) continue;
      const id = r.cliSessionId ?? r.sessionId.slice("local_".length);
      if (!SESSION_ID_RE.test(id) || live.has(id)) continue;
      const groups = seen.get(id);
      if (!groups && r.prKeys.length === 0) continue;
      nextPaused.set(id, r.sessionId);
      const info: ClaudeSessionInfo = {
        id,
        name: r.title,
        // Desktop pauses a session that waits for an answer too; opening it resumes it.
        status: r.asksUser ? "waiting" : "paused",
        where: "desktop",
        prKeys: groups ? [] : r.prKeys,
        repoKeys: [],
        branch: null,
        lastActivityAt: r.lastActivityAt,
        stopped: true,
      };
      if (r.asksUser) info.waitingFor = STANDING_ASK_WAITS_FOR;
      if (groups) info.groups = groups;
      sessions.push(info);
    }
    paused = nextPaused;
    // Desktop lists the last 14 days of sessions; one gone from both lists is gone.
    const keep = new Set<string>(live.keys());
    for (const r of records) keep.add(r.cliSessionId ?? r.sessionId.slice("local_".length));
    saveGroupsSeen(seen, keep);
    return sessions.sort((a, b) => a.id.localeCompare(b.id));
  }

  return {
    /** The running sessions. Concurrent calls share one scan. */
    scan(): Promise<ClaudeSessionInfo[]> {
      inFlight ??= scanOnce().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },

    /**
     * Brings the session to the front: the Desktop session through its link
     * (`openUrl` is Electron's `shell.openExternal`, injected so this module
     * stays Electron-free), a CLI session by the terminal tab on its tty.
     */
    async focus(
      sessionId: string,
      deps: {
        openUrl: (url: string) => Promise<void>;
        terminal?: () => ClaudeTerminal;
        platform?: NodeJS.Platform;
        exec?: typeof execText;
        openTerminal?: typeof openTerminalWith;
      },
    ): Promise<FocusClaudeSessionResult> {
      const entry = entries.get(sessionId);
      // Desktop opens its session whether or not a process runs it — opening
      // a paused one resumes it.
      const hostSessionId = entry && sessionWhere(entry) === "desktop" ? entry.hostSessionId : paused.get(sessionId);
      if (hostSessionId) {
        try {
          await deps.openUrl(claudeDesktopSessionUrl(hostSessionId));
          return { ok: true };
        } catch (e) {
          return { ok: false, error: `Could not open Claude Desktop: ${(e as Error).message}` };
        }
      }
      if (!entry || !alive(entry.pid)) return { ok: false, error: "This Claude session is no longer running." };
      const where = sessionWhere(entry);
      if (where === "background") {
        return { ok: false, error: `“${entry.name}” runs in the background — it has no window to switch to.` };
      }
      if ((deps.platform ?? process.platform) !== "darwin") {
        return { ok: false, error: `Switching to a terminal is supported on macOS only. The session runs in ${entry.cwd}.` };
      }
      const run = deps.exec ?? execText;
      let tty: string;
      try {
        tty = await run("ps", ["-o", "tty=", "-p", String(entry.pid)]);
      } catch (e) {
        return { ok: false, error: `Could not look the session's terminal up: ${(e as Error).message}` };
      }
      if (!/^[\w/.-]+$/.test(tty) || tty === "??") {
        return { ok: false, error: `“${entry.name}” has no terminal to switch to.` };
      }
      const device = tty.startsWith("/dev/") ? tty : `/dev/${tty}`;
      let denied = false;
      const focusTerminal = async (target: string): Promise<boolean> => {
        for (const app of ["iterm", "terminal"] as const) {
          try {
            const out = await run("osascript", focusTtyScript(app, target).flatMap((l) => ["-e", l]));
            if (out === "ok") return true;
          } catch (e) {
            // An uninstalled app or denied Automation access can leave the other usable.
            if (/-1743/.test((e as Error).message)) denied = true;
          }
        }
        return false;
      };
      if (await focusTerminal(device)) return { ok: true };

      // The pane has its own pty. iTerm2 and Terminal see the attached client's
      // tty, which is also the client tmux must switch to the exact pane.
      const target = await tmuxPane(device, run);
      if (target) {
        for (const client of target.clients) {
          if (!(await focusTerminal(client.device))) continue;
          try {
            // A window can be linked into several sessions. Keep this client in its own.
            await run("tmux", ["switch-client", "-E", "-Z", "-c", client.device, "-t", `${client.session}:.${target.pane}`]);
            return { ok: true };
          } catch {
            return { ok: false, error: `Could not select the tmux pane of “${entry.name}” (${device}).` };
          }
        }
        if (!denied || target.clients.length === 0) {
          const pane = `${target.session}:.${target.pane}`;
          const socket = await run("tmux", ["display-message", "-p", "-t", pane, "#{socket_path}"]).catch(() => "");
          if (!path.isAbsolute(socket) || /[\x00-\x1f\x7f]/.test(socket)) {
            return { ok: false, error: `Could not find the tmux server for “${entry.name}”.` };
          }
          try {
            const terminal = deps.terminal?.() ?? "auto";
            const posix = `command tmux -N -S ${shellQuote(socket)} attach-session -t ${shellQuote(pane)}`;
            await (deps.openTerminal ?? openTerminalWith)({ posix, windows: [] }, { terminal: terminal === "desktop" ? "auto" : terminal });
            return { ok: true };
          } catch (e) {
            return { ok: false, error: `Could not open a terminal for the tmux session of “${entry.name}”: ${(e as Error).message}` };
          }
        }
      }
      return {
        ok: false,
        error: denied
          ? "PR Dashboard is not allowed to control the terminal — allow it in System Settings → Privacy & Security → Automation."
          : `Could not find the iTerm2 or Terminal tab of “${entry.name}” (${device}).`,
      };
    },
  };
}
