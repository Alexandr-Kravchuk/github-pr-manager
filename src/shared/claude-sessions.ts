import { GROUP_MARKER_PREFIX, appleScriptString, groupMarkerOf, prRemoteKey, type GroupLaunchKind } from "./claude-launch";
import { ISSUE_KEY_PATTERN } from "./issue-key";
import type { ClaudeSessionInfo, PullRequest } from "./types";

// Which running Claude Code session works on which PR, and what the card says
// about it. Node-free like `claude-launch.ts`: the renderer value-imports
// `sessionsForPr` to match the sessions main pushes against each card. Reading
// the session registry and the transcripts lives in `main/claude-sessions.ts`.

/** A PR link: exactly `owner/repo` between the host and `/pull/N`. */
const PR_URL_RE = /https?:\/\/[^\s/"'<>()[\]]+\/[^\s/"'<>()[\]]+\/[^\s/"'<>()[\]]+\/pull\/\d+/gi;

/** `host/owner/repo/pull/N` in lower case, or null when `url` is not a PR link. */
export function prUrlKey(url: string): string | null {
  const m = /^https?:\/\/([^\s/]+)\/([^\s/]+)\/([^\s/]+)\/pull\/(\d+)/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}/${m[3]}/pull/${m[4]}`.toLowerCase() : null;
}

/** The PR keys of every PR link in `text`, `/files` and query suffixes dropped. */
export function extractPrKeys(text: string): string[] {
  const keys = new Set<string>();
  for (const m of text.matchAll(PR_URL_RE)) {
    const key = prUrlKey(m[0]);
    if (key) keys.add(key);
  }
  return [...keys];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/**
 * What one transcript line binds the session to, when the line is a prompt
 * the user sent; nothing for anything else. Tool results, skill bodies (`isMeta`), subagent
 * turns, messages from other sessions (`origin.kind` "peer") and task
 * notifications quote PR links the user never asked this session about — a
 * routine's report alone lists dozens. Transcripts written before Claude Code
 * recorded `origin` are judged by the content alone. System reminders the app
 * adds to a prompt are dropped too, for the same reason. A prompt a group
 * heading started (`groupMarker`) gives its kind and Jira key instead of PR
 * keys: it lists every PR of the group but works on none of them itself.
 */
export function promptLinks(line: string): {
  prKeys: string[];
  group: { kind: GroupLaunchKind; key: string } | null;
} {
  const none = { prKeys: [], group: null };
  // Most lines are tool traffic megabytes long — skip them before parsing. A
  // group prompt counts without a PR link: a custom template need not list any.
  if (!line.includes('"type":"user"') || (!line.includes("/pull/") && !line.includes(GROUP_MARKER_PREFIX))) return none;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return none;
  }
  if (!isRecord(entry) || entry.type !== "user" || entry.isMeta === true || entry.isSidechain === true) return none;
  if (isRecord(entry.origin) && entry.origin.kind !== "human") return none;
  const message = entry.message;
  if (!isRecord(message) || message.role !== "user") return none;
  const texts: string[] = [];
  if (typeof message.content === "string") {
    texts.push(message.content);
  } else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!isRecord(block)) continue;
      if (block.type === "tool_result") return none;
      if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    }
  }
  const text = texts.join("\n").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  const group = groupMarkerOf(text);
  return group ? { prKeys: [], group } : { prKeys: extractPrKeys(text), group: null };
}

/** The PR keys one transcript line binds the session to (`promptLinks`). */
export function promptPrKeys(line: string): string[] {
  return promptLinks(line).prKeys;
}

const TOOL_USE_ID_RE = /<tool-use-id>(toolu_[A-Za-z0-9_]{1,100})<\/tool-use-id>/g;
/** How a background launch answers at once: an `Agent` call's result, and a `Workflow` call's. */
const ASYNC_LAUNCH_PREFIXES = ["Async agent launched", "Workflow launched in background"];

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isRecord(b) && b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .join("\n");
}

/**
 * The PR a `Workflow` call was started for: its `args.pr` (what the
 * creatio-code-review workflow takes), else the first PR link of its args.
 * Claude Code writes the args as an object or as JSON text.
 */
function workflowPrKey(args: unknown): string | undefined {
  let value = args;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      // Plain text, like `/creatio-code-review-workflow <PR URL>` passes.
    }
  }
  const own = isRecord(value) && typeof value.pr === "string" ? extractPrKeys(value.pr)[0] : undefined;
  return own ?? extractPrKeys(typeof value === "string" ? value : JSON.stringify(value) ?? "")[0];
}

/**
 * What one line of a routine's transcript says about the subagents it drives
 * PRs with: an `Agent` call whose prompt names a PR (`launched` — the first PR
 * link of the prompt, the one it was started for; the rest are its context,
 * a stack's base or a linked PR) or a `Workflow` call whose args do (the
 * review routine starts one per PR), and the calls that ended (`ended`) — a
 * synchronous agent's result, or the task notification of a background one.
 * A routine is bound to no PR by its prompts (`promptLinks` reads none of
 * them), so this is how a card learns a routine is working on it right now.
 */
export function agentTraffic(line: string): { launched: Array<{ id: string; prKey: string }>; ended: string[] } {
  const none = { launched: [], ended: [] };
  const maybeLaunch = line.includes('"tool_use"') && line.includes("/pull/");
  const maybeResult = line.includes('"tool_result"');
  const maybeNotice = line.includes("<tool-use-id>");
  if (!maybeLaunch && !maybeResult && !maybeNotice) return none;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return none;
  }
  if (!isRecord(entry) || entry.isSidechain === true) return none;
  const launched: Array<{ id: string; prKey: string }> = [];
  const ended: string[] = [];
  // A finished background agent: queued first, then handed over as a prompt.
  const notice =
    entry.type === "queue-operation"
      ? entry.content
      : entry.type === "user" && isRecord(entry.origin) && entry.origin.kind === "task-notification" && isRecord(entry.message)
      ? entry.message.content
      : null;
  if (typeof notice === "string" && notice.includes("<task-notification>")) {
    for (const m of notice.matchAll(TOOL_USE_ID_RE)) ended.push(m[1]);
  }
  const message = entry.message;
  if (isRecord(message) && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!isRecord(block)) continue;
      if (
        entry.type === "assistant" &&
        block.type === "tool_use" &&
        (block.name === "Agent" || block.name === "Task" || block.name === "Workflow")
      ) {
        const input = isRecord(block.input) ? block.input : {};
        const prompt = typeof input.prompt === "string" ? input.prompt : "";
        const prKey = block.name === "Workflow" ? workflowPrKey(input.args) : extractPrKeys(prompt)[0];
        if (typeof block.id === "string" && prKey) launched.push({ id: block.id, prKey });
      } else if (entry.type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
        // A background launch answers at once; it ends with its notification.
        const text = resultText(block.content);
        if (!ASYNC_LAUNCH_PREFIXES.some((prefix) => text.startsWith(prefix))) ended.push(block.tool_use_id);
      }
    }
  }
  return { launched, ended };
}

const STATUS_RANK: Record<ClaudeSessionInfo["status"], number> = { waiting: 0, busy: 1, idle: 2, paused: 3 };
const TITLE_ISSUE_KEY_RE = new RegExp(`\\b${ISSUE_KEY_PATTERN}\\b`, "i");
const TEST_CASE_KEY_RE = /\bRND-T\d+\b/i;

/**
 * The sessions working on `pr`, the one that most needs the user first: asked
 * a question, then working, then idle, then paused; a session with a window
 * before one without; the latest of several paused ones first. A known checkout
 * must belong to the PR's repository or its head fork. An exact head branch
 * there or an explicit PR link identifies a session.
 * The title's issue or test case key disambiguates multiple links in that
 * repository, and can match a session in the repository before it has a link.
 * Groups and routines use only their explicit PR associations.
 */
export function sessionsForPr(
  pr: Pick<PullRequest, "url" | "repo" | "headRefName" | "headRepository" | "issueKey" | "title">,
  sessions: readonly ClaudeSessionInfo[],
): ClaudeSessionInfo[] {
  const key = prUrlKey(pr.url);
  const repo = prRemoteKey(pr);
  const fork = pr.headRepository ? prRemoteKey({ url: pr.url, repo: pr.headRepository }) : null;
  const repoPrefix = repo === null ? null : `${repo}/pull/`;
  const testCase = (pr.title.match(TEST_CASE_KEY_RE) ?? pr.headRefName.match(TEST_CASE_KEY_RE))?.[0].toUpperCase();
  const issueKey = pr.issueKey?.toUpperCase();
  return sessions
    .filter((session) => {
      const linked = key !== null && session.prKeys.includes(key);
      if (session.groups?.length || session.routine) return linked;

      const sameRepo = (repo !== null && session.repoKeys.includes(repo)) ||
        (fork !== null && session.repoKeys.includes(fork));
      if (repo !== null && session.repoKeys.length > 0 && !sameRepo) return false;
      if (sameRepo && session.branch === pr.headRefName) return true;

      const namedTestCase = session.name.match(TEST_CASE_KEY_RE)?.[0].toUpperCase();
      const namedIssue = session.name.match(TITLE_ISSUE_KEY_RE)?.[0].toUpperCase();
      const titleMatches = testCase && namedTestCase
        ? testCase === namedTestCase
        : issueKey && namedIssue
          ? issueKey === namedIssue
          : undefined;
      const linksInRepo = repoPrefix === null ? [] : session.prKeys.filter((link) => link.startsWith(repoPrefix));
      if (linked) return titleMatches !== false || linksInRepo.length < 2;
      return sameRepo && titleMatches === true && linksInRepo.length === 0;
    })
    .sort(bySessionNeed);
}

/** The order `sessionsForPr` and `sessionsForGroup` give: the one that most needs the user first. */
function bySessionNeed(a: ClaudeSessionInfo, b: ClaudeSessionInfo): number {
  return (
    STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
    Number(a.where === "background") - Number(b.where === "background") ||
    (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) ||
    a.name.localeCompare(b.name)
  );
}

/** The sessions a group heading's Jira key started, either kind, in `sessionsForPr`'s order. */
export function sessionsForGroup(key: string, sessions: readonly ClaudeSessionInfo[]): ClaudeSessionInfo[] {
  return sessions.filter((s) => s.groups?.some((g) => g.key === key)).sort(bySessionNeed);
}

/** Which kind of group session `session` is for `key` — "Review all" when it was started for both. */
export function groupKindOf(session: ClaudeSessionInfo, key: string): GroupLaunchKind {
  return session.groups?.some((g) => g.key === key && g.kind === "review") ? "review" : "explain";
}

/**
 * The session a PR's Claude button shows — one with a window first, since a
 * click switches to it — taken from `sessionsForPr`'s ordering.
 */
export function shownSession(sessions: readonly ClaudeSessionInfo[]): ClaudeSessionInfo | undefined {
  return sessions.find((s) => s.where !== "background") ?? sessions[0];
}

/**
 * Whether the PR's card glows, and in which colour: only while the shown
 * session works or waits for the user. Idle and paused ones leave the card plain.
 */
export function sessionGlow(session: ClaudeSessionInfo | undefined): "busy" | "waiting" | null {
  return session?.status === "busy" || session?.status === "waiting" ? session.status : null;
}

/** What the button says while a session works on the PR. */
export const SESSION_STATUS_TEXT: Record<ClaudeSessionInfo["status"], string> = {
  busy: "Working",
  waiting: "Needs you",
  idle: "Idle",
  paused: "Paused",
};

/** What the button says while a routine's subagent works on the PR. */
export const ROUTINE_BUSY_TEXT = "Routine";

/**
 * What a group heading's button says while one of its sessions runs. Not the
 * card's words: on a heading "Needs you" read as "these reviews need you", and
 * a finished overview — its result there to read — would say only "Idle". A
 * "Review all" parent is idle both while its nested reviews run and once it
 * has summed them up, so its idle word claims neither.
 */
export const GROUP_STATUS_TEXT: Record<GroupLaunchKind, Record<ClaudeSessionInfo["status"], string>> = {
  explain: {
    busy: "Explaining…",
    waiting: "Overview asks you",
    idle: "Overview ready",
    paused: "Overview paused",
  },
  review: {
    busy: "Reviewing…",
    waiting: "Review asks you",
    idle: "Review idle",
    paused: "Review paused",
  },
};

const SESSION_STATUS_PHRASE: Record<ClaudeSessionInfo["status"], string> = {
  busy: "working",
  waiting: "waiting for you",
  idle: "idle — its last turn ended",
  paused: "paused by Claude Desktop — opening it resumes it",
};

const SESSION_WHERE_TEXT: Record<ClaudeSessionInfo["where"], string> = {
  desktop: "in Claude Desktop",
  terminal: "in a terminal",
  background: "in the background, with no window to switch to",
};

/** One line on a session: its title, what it is doing and where it runs. */
export function describeSession(s: ClaudeSessionInfo): string {
  const status = s.status === "waiting" && s.waitingFor ? `waiting for you (${s.waitingFor})` : SESSION_STATUS_PHRASE[s.status];
  return `${s.routine ? "routine " : ""}“${s.name}” — ${status}, ${SESSION_WHERE_TEXT[s.where]}`;
}

/**
 * Claude Desktop's link to an existing Code session — the `link` the app gives
 * a session "to open it from outside". Takes the Desktop's own id
 * (`local_…`, the registry's `hostSessionId`), not Claude Code's session id.
 */
export function claudeDesktopSessionUrl(hostSessionId: string): string {
  return `claude://claude.ai/epitaxy/${encodeURIComponent(hostSessionId)}`;
}

/**
 * The osascript lines that bring the terminal tab on `tty` to the front, in
 * iTerm2 (`app` "iterm") or Terminal. Each prints "ok" when it found the tab
 * and "missing" otherwise; neither starts the app when it isn't running. They
 * are separate scripts because a script naming iTerm2's terms does not
 * compile where iTerm2 isn't installed.
 *
 * The window is brought forward last: `w`, `t` and `s` are positions in the
 * `windows` list, and raising a window reorders it — selecting the tab after
 * that picked the tab at the same position in whichever window took the old
 * place, so with two windows the right window came up on the wrong tab.
 */
export function focusTtyScript(app: "iterm" | "terminal", tty: string): string[] {
  const target = appleScriptString(tty);
  if (app === "iterm") {
    return [
      `if application id "com.googlecode.iterm2" is not running then return "missing"`,
      `tell application id "com.googlecode.iterm2"`,
      "repeat with w in windows",
      "repeat with t in tabs of w",
      "repeat with s in sessions of t",
      `if tty of s is ${target} then`,
      "tell t to select",
      "tell s to select",
      "tell w to select",
      "activate",
      `return "ok"`,
      "end if",
      "end repeat",
      "end repeat",
      "end repeat",
      "end tell",
      `return "missing"`,
    ];
  }
  return [
    `if application "Terminal" is not running then return "missing"`,
    `tell application "Terminal"`,
    "repeat with w in windows",
    "repeat with t in tabs of w",
    `if tty of t is ${target} then`,
    "set miniaturized of w to false",
    "set selected tab of w to t",
    "set index of w to 1",
    "activate",
    `return "ok"`,
    "end if",
    "end repeat",
    "end repeat",
    "end tell",
    `return "missing"`,
  ];
}
