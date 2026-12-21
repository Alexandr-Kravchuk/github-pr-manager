// A drive run's result, read by the app from the run's worktree, and the push
// the app makes with it. The session commits; it never pushes — its guard
// refuses `git push`, and its environment (`sessionGitEnv`) takes away the means:
// no network, no credential helper, no SSH. The app pushes, as a
// fast-forward only, the exact commit you were shown.
//
// Every git command the app runs in the worktree names its git folder and
// work tree outright (`--git-dir`, `--work-tree`: a rewritten `.git` file
// can't send it elsewhere) and runs nothing the repository could have been
// made to run: hooks point at a fresh empty folder of its own (and the push
// adds `--no-verify` — a hook manager such as lefthook reads its commands
// from worktree files), no fsmonitor, no external diff or textconv. Before
// the push, a fingerprint of everything git would read — every config file
// it loads (includes too), the repository's hooks, the worktree's links to
// its git folder, and your SSH config for an SSH remote — must match the one
// taken before the session. All of this matters only if you let a drive run
// your tests: by default it runs no code of yours, and none of it can.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentDriveResult } from "../../shared/types";
import type { GitRunner } from "./worktrees";

const PATCH_MAX = 100_000;

/** Where a worktree's git lives, as read before the session. */
export interface GitPlace {
  /** The worktree itself. */
  workTree: string;
  /** Its own git folder (`.git/worktrees/<name>`). */
  gitDir: string;
}

/**
 * A fresh empty folder for core.hooksPath, made for one operation and
 * removed after it: nothing can have been put there in advance.
 */
export function withNoHooks<T>(fn: (hooksDir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prd-nohooks-"));
  const run = async () => {
    if (fs.readdirSync(dir).length > 0) throw new Error("the empty hooks folder wasn't empty");
    return fn(dir);
  };
  return run().finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

/**
 * Global git options for an app command in a run's worktree: the git folder
 * named outright, and none of the programs a config can make git start for
 * reading — hooks, fsmonitor, signature checks (gpg), a pager.
 */
export function safeGit(hooksDir: string, place?: GitPlace): string[] {
  const off = [
    `core.hooksPath=${hooksDir}`,
    "core.fsmonitor=false",
    "core.pager=cat",
    "log.showSignature=false",
    "gpg.program=pr-agent-no-gpg",
    "gpg.ssh.program=pr-agent-no-gpg",
    "gpg.x509.program=pr-agent-no-gpg",
  ];
  return [...(place ? [`--git-dir=${place.gitDir}`, `--work-tree=${place.workTree}`] : []), ...off.flatMap((c) => ["-c", c])];
}

/** Plain-text diffs only: no external diff program, no textconv filter, whatever the repository configures. */
const PLAIN = ["--no-color", "--no-ext-diff", "--no-textconv"];

/**
 * A drive that merged the base in: `base..HEAD` as one diff would show every
 * change the base brought (a card listed 43 of master's commits and 98 files
 * for 2 commits of the run). So each commit of the branch's own line, in
 * order, with a merge shown against git's own merge of its parents
 * (`--diff-merges=remerge`): what the run resolved by hand, never what the
 * base changed. The stat sums the commits' counts per file.
 */
async function withoutBaseChanges(g: (args: string[]) => Promise<string>, range: string): Promise<{ stat: string; patch: string }> {
  const own = ["--first-parent", "--diff-merges=remerge", "--no-show-signature", ...PLAIN];
  const patch = await g(["log", ...own, "--reverse", "-p", "--format=commit %h %s%n", range]);
  const numstat = await g(["log", ...own, "--numstat", "--format=", range]);
  const files = new Map<string, { add: number; del: number; binary: boolean }>();
  for (const line of numstat.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    const f = files.get(m[3]) ?? { add: 0, del: 0, binary: false };
    if (m[1] === "-") f.binary = true;
    else {
      f.add += Number(m[1]);
      f.del += Number(m[2]);
    }
    files.set(m[3], f);
  }
  if (files.size === 0) return { stat: "", patch };
  let add = 0;
  let del = 0;
  const rows = [...files].map(([name, f]) => {
    add += f.add;
    del += f.del;
    return ` ${name} | ${f.binary ? "Bin" : `+${f.add} -${f.del}`}`;
  });
  const n = files.size;
  rows.push(` ${n} file${n === 1 ? "" : "s"} changed, ${add} insertion${add === 1 ? "" : "s"}(+), ${del} deletion${del === 1 ? "" : "s"}(-)`);
  return { stat: rows.join("\n"), patch };
}

/**
 * The commits a drive run made on top of `base` (oldest first), their stat
 * and patch, the head they end at — the one commit a Push may send — and
 * whether they are a fast-forward of `base`: a rebase or an amend of a
 * commit that was already there is not, and is never pushed.
 */
export async function collectDrive(
  git: GitRunner,
  dir: string,
  base: string,
  reasons: string[],
  hooksDir: string,
  place?: GitPlace,
): Promise<{ drive: AgentDriveResult; fastForward: boolean; merges: number }> {
  if (!/^[0-9a-f]{7,40}$/.test(base)) throw new Error(`no head commit to compare with (${base || "none"})`);
  const g = (args: string[]) => git([...safeGit(hooksDir, place), ...args], dir);
  const range = `${base}..HEAD`;
  const head = (await g(["rev-parse", "HEAD"])).trim();
  // The branch's own line only: a merge of the base is one commit here, not every base commit it brought in.
  const log = await g(["log", "--first-parent", "--no-color", "--no-show-signature", "--format=%H%x09%s", range]);
  const commits = log
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const [oid, ...subject] = l.split("\t");
      return { oid: oid.trim(), subject: subject.join("\t").trim() };
    })
    .reverse();
  if (commits.length === 0) return { drive: { base, head, reasons, commits, stat: "", patch: "" }, fastForward: true, merges: 0 };
  let fastForward = true;
  try {
    await g(["merge-base", "--is-ancestor", base, "HEAD"]);
  } catch {
    fastForward = false;
  }
  // Merge commits among them: a stack's layer must not get one (its history has to stay linear).
  const merges = Number.parseInt((await g(["rev-list", "--count", "--min-parents=2", range])).trim(), 10) || 0;
  const ownMerges = Number.parseInt((await g(["rev-list", "--count", "--first-parent", "--min-parents=2", range])).trim(), 10) || 0;
  const whole = async () => ({ stat: await g(["diff", ...PLAIN, "--stat", range]), patch: await g(["diff", ...PLAIN, range]) });
  // `--diff-merges=remerge` needs git 2.36+: an older git refuses it, and the card falls back to the whole range rather than to no card at all.
  let { stat, patch } = ownMerges > 0 ? await withoutBaseChanges(g, range).catch(whole) : await whole();
  if (patch.length > PATCH_MAX) patch = `${patch.slice(0, PATCH_MAX)}\n… (cut at 100 kB)`;
  return { drive: { base, head, reasons, commits, stat: stat.trim(), patch }, fastForward, merges };
}

/** A branch name the app will put in a refspec: plain characters, no `..`, not an option. */
export function isPlainBranch(name: string): boolean {
  return /^[A-Za-z0-9._/-]+$/.test(name) && !name.startsWith("-") && !name.includes("..") && !name.endsWith(".lock") && !name.endsWith("/");
}

/** An SSH remote: ssh reads ~/.ssh/config, which can name programs to run. */
export function isSshUrl(url: string): boolean {
  return /^(ssh:\/\/|git@|[^/:@\s]+@[^/:\s]+:)/.test(url);
}

/**
 * The push: the exact commit you were shown (`<oid>:refs/heads/<branch>`, not
 * HEAD), to the remote URL read before the session started (not a remote
 * name the session could have repointed), never `--force` — git itself
 * refuses anything but a fast-forward — and with no hook run.
 */
export function pushArgs(url: string, oid: string, branch: string, hooksDir: string, place?: GitPlace, sshConfig?: string): string[] {
  if (!isPlainBranch(branch)) throw new Error(`"${branch}" isn't a branch name the agent pushes to`);
  if (!/^[0-9a-f]{40}$/.test(oid)) throw new Error(`"${oid}" isn't a commit the agent pushes`);
  if (!/^(https?:\/\/|ssh:\/\/|git@)[^\s]+$/.test(url) || url.startsWith("-")) throw new Error(`"${url}" isn't a remote URL the agent pushes to`);
  if (sshConfig !== undefined && /["\\]/.test(sshConfig.replace(/\\/g, "/"))) throw new Error("the SSH snapshot's path can't be quoted for ssh");
  // An SSH push reads only the app's snapshot of your SSH settings.
  const ssh = sshConfig !== undefined ? ["-c", `core.sshCommand=ssh -F "${sshConfig.replace(/\\/g, "/")}"`] : [];
  return [...safeGit(hooksDir, place), ...ssh, "push", "--no-verify", url, `${oid}:refs/heads/${branch}`];
}

/**
 * Branch tracking a push never reads: the agent pushes to a URL and a
 * refspec it names itself, so `branch.<name>.remote` / `.merge` decide
 * nothing. Every session in the same clone writes them (`git push -u`, a new
 * branch), and the clone's config is shared, so counting them refused the
 * push of a drive whenever another session set up a branch meanwhile.
 * `pushRemote` and every other key still count.
 */
export function isTrackingKey(key: string): boolean {
  return /^branch\..+\.(remote|merge)$/i.test(key);
}

/**
 * What git reads from its config for this worktree — includes too — from
 * `git config --list --show-origin -z`: NUL-separated origin, then
 * `key\nvalue` (a key with no value has no newline), never quoted. One line
 * per entry from a file, in git's order, the tracking keys left out.
 */
export function parseConfigEntries(out: string, cwd: string): string[] {
  const parts = out.split("\0");
  const lines: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    // The app's own `-c` settings (a fresh hooks folder each call) are not the repository's.
    if (!parts[i].startsWith("file:")) continue;
    const origin = `file:${path.resolve(cwd, parts[i].slice(5))}`;
    const nl = parts[i + 1].indexOf("\n");
    const key = nl < 0 ? parts[i + 1] : parts[i + 1].slice(0, nl);
    if (isTrackingKey(key)) continue;
    lines.push(`${origin}\0${parts[i + 1]}`);
  }
  return lines;
}

export async function configEntries(git: GitRunner, place: GitPlace, hooksDir: string): Promise<string[]> {
  const out = await git([...safeGit(hooksDir, place), "config", "--list", "--show-origin", "-z"], place.workTree);
  return parseConfigEntries(out, place.workTree);
}

/** Where an SSH remote URL points: `git@host:path` or `ssh://[user@]host[:port]/path`; null for anything else. */
export function sshTarget(url: string): { host: string; user?: string; port?: string } | null {
  const scp = /^([^@/\s]+)@([^:/\s]+):[^\s]+$/.exec(url);
  if (scp && !url.startsWith("ssh://")) return { user: scp[1], host: scp[2] };
  const u = /^ssh:\/\/(?:([^@/\s]+)@)?([^:/\s]+)(?::(\d+))?\/[^\s]*$/.exec(url);
  if (!u) return null;
  return { host: u[2], ...(u[1] ? { user: u[1] } : {}), ...(u[3] ? { port: u[3] } : {}) };
}

export type SshResolver = (args: string[]) => string;

/**
 * Your SSH settings for a remote, resolved by ssh itself (`ssh -G`) before
 * the session, as text the app keeps in memory — never in a file a session
 * could reach. The push writes it to a fresh temporary file
 * (`withSshSnapshot`) and runs `ssh -F <that file>`, so nothing in ~/.ssh
 * or the system's ssh config (an Include, a ProxyCommand, a Match exec) is
 * read for it. Null for a remote that isn't SSH; throws when ssh can't
 * resolve the host.
 */
export function snapshotSsh(url: string, resolve: SshResolver): string | null {
  const t = sshTarget(url);
  if (!t) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(t.host) || (t.user && !/^[A-Za-z0-9._-]+$/.test(t.user))) throw new Error(`"${url}" isn't an SSH address the agent pushes to`);
  const out = resolve(["-G", ...(t.port ? ["-p", t.port] : []), ...(t.user ? ["-l", t.user] : []), t.host]);
  if (!/^host /m.test(out)) throw new Error(`ssh couldn't resolve ${t.host}`);
  return out;
}

/** The snapshot in a fresh private file for the length of one push, then gone; no file without a snapshot. */
export function withSshSnapshot<T>(snapshot: string | undefined, fn: (file: string | undefined) => Promise<T>): Promise<T> {
  if (snapshot === undefined) return fn(undefined);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prd-ssh-"));
  const file = path.join(dir, "ssh_config");
  fs.writeFileSync(file, snapshot, { mode: 0o600 });
  return fn(file).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

/**
 * One fingerprint of what git (and ssh) would read for a push: every config
 * entry git reads, includes and all, but branch tracking (`isTrackingKey`),
 * the repository's hooks, the worktree's links to its git
 * folder (`.git`, `commondir`, `gitdir`). SSH settings aren't in it: an
 * SSH push reads only the app's own snapshot of them (`snapshotSsh`). Taken
 * before a drive session and again before its push.
 */
export async function gitFingerprint(git: GitRunner, place: GitPlace, commonDir: string, url: string): Promise<string> {
  const h = createHash("sha256");
  const add = (label: string, file: string) => {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      text = "<none>";
    }
    h.update(`${label}\0${file}\0${text}\0`);
  };
  // The config as git reads it, not the files: a tracking entry another
  // session writes into the shared clone changes nothing a push reads.
  const entries = await withNoHooks((hooksDir) => configEntries(git, place, hooksDir));
  for (const e of entries) h.update(`config\0${e}\0`);
  add("commondir", path.join(place.gitDir, "commondir"));
  add("gitdir", path.join(place.gitDir, "gitdir"));
  add(".git", path.join(place.workTree, ".git"));
  try {
    const hooks = path.join(commonDir, "hooks");
    for (const name of fs.readdirSync(hooks).sort()) add(`hook:${name}`, path.join(hooks, name));
  } catch {
    h.update("hooks\0<none>\0");
  }
  return h.digest("hex");
}

/**
 * The config file a git build ships with, beside its programs: git's
 * `$(prefix)/share/git-core/gitconfig` for an exec path of
 * `$(prefix)/libexec/git-core`. Apple's git reads one in Xcode (or the
 * Command Line Tools) that sets `credential.helper=osxkeychain`; its
 * `--show-scope` says "unknown", and `git var GIT_CONFIG_SYSTEM` names
 * /etc/gitconfig instead. Not trusting it refused every push place after a
 * restart on a Mac with Apple's git.
 */
export function gitBuiltinConfig(execPath: string): string {
  return path.resolve(execPath, "..", "..", "share", "git-core", "gitconfig");
}

/**
 * The files `git var GIT_CONFIG_SYSTEM` / `GIT_CONFIG_GLOBAL` print, one per
 * line (the global one may name two: XDG's and ~/.gitconfig). Only absolute
 * paths: they are compared with the origins git lists.
 */
export function gitVarFiles(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && path.isAbsolute(l));
}

/**
 * Settings in the repository's own config that would send a push somewhere
 * else or start a program for it — `url.<x>.insteadOf`/`pushInsteadOf`
 * rewrite even a URL given outright, `core.sshCommand`/`core.gitProxy` run
 * one. Read from `git config --list --show-origin --name-only -z`; only keys
 * from files under `repoDirs` count (your global config is yours). A push
 * place rebuilt after a restart (`recovered`) has no fingerprint from before
 * the session to vouch for these, so it is refused while any is there.
 */
export function redirectingKeys(
  out: string,
  cwd: string,
  repoDirs: readonly string[],
  userFiles: readonly string[] = [],
  allowed?: (key: string, file: string) => boolean,
): string[] {
  const parts = out.split("\0");
  const found: string[] = [];
  const inRepo = (file: string) =>
    repoDirs.some((d) => {
      const rel = path.relative(path.resolve(d), file);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
  const users = new Set(userFiles.map((f) => path.resolve(f)));
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const origin = parts[i];
    const key = parts[i + 1].toLowerCase();
    // An include sends git to a file nobody vouches for: refused whatever it holds.
    if (/^include(if\..+)?\.path$/.test(key)) found.push(key);
    if (!origin.startsWith("file:")) continue;
    const file = path.resolve(cwd, origin.slice(5));
    if (!inRepo(file)) {
      // Your own config files are yours; a file from anywhere else came in through an include.
      if (!users.has(file)) found.push(`${key} (from ${file})`);
      continue;
    }
    if (allowed?.(key, file)) continue;
    if (
      /^url\..+\.(push)?insteadof$/.test(key) ||
      /^remote\..+\.(pushurl|receivepack|uploadpack|proxy)$/.test(key) ||
      /^(credential|http|protocol)\./.test(key) ||
      ["core.sshcommand", "core.gitproxy", "core.askpass"].includes(key)
    ) {
      found.push(key);
    }
  }
  return [...new Set(found)];
}
