import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { applyStreamEvent, initialProgress, parseStreamLine, type RunProgress } from "../../shared/agent-stream";
import { awakeDeadline, buildClaudeArgs, endsInput, interruptRequest, runEnv, userMessage, type RunHandle, type RunOutcome, type RunSpec } from "./runner";

// A run that outlives the app. An update or "Restart PR Dashboard" used to
// end every session in flight — a review half an hour in started over in its
// session (`recoverInterrupted`), and one waiting on its Workflow lost the
// Workflow's result. So the session's stdio belongs to a small supervisor the
// app starts detached, not to the app: the app quits and comes back, and the
// supervisor keeps claude's stdin open and its stdout on disk meanwhile.
//
// The supervisor is the operating system's own shell, never the app's binary:
// on Windows the installer stops every process running from the install
// folder (`allowOnlyOneInstallerInstance.nsh`), and on macOS the update swaps
// the app's bundle under it. macOS and Linux: `/bin/sh` (POSIX, always there —
// perl and python are not promised). Windows: Windows PowerShell 5.1 from
// System32, .NET only, no cmdlet — not even New-Object: objects through
// [Type]::new (PowerShell 5.0+) — since a PSModulePath inherited from
// PowerShell 7 breaks module loading. Its kill ends claude's whole process
// tree (taskkill /T /F), as Node's job object did for a child of the app.
//
// It is kept dumb, and the same on both: files in the run's `proc` folder,
// beside its guard file, where no session writes.
//   inbox/<seq>.in   what goes to claude's stdin, in name order (written to a
//                    temporary name and renamed, so never read half-written);
//   inbox/close      close claude's stdin (the app decides when: `endsInput`);
//   inbox/kill       end claude (Stop, the time limit, a Quit);
//   out.jsonl        claude's stdout as it came, err.log its stderr;
//   claude.pid       claude's process id; alive — touched every ~2 s;
//   exit.json        {code, killed, reason} once claude has ended — the last
//                    write; reason, when killed: "kill" (the app asked through
//                    inbox/kill) or "cap" (its own cap ran out). A supervisor
//                    from before reason writes none.
// The app writes supervisor.json (pid, start, time limit) and awake.json (the
// awake time the run's limit has used, `awakeDeadline`) beside them.

export const PROC_DIR = "proc";
const F = {
  supervisor: "supervisor.json",
  out: "out.jsonl",
  err: "err.log",
  exit: "exit.json",
  inbox: "inbox",
  awake: "awake.json",
  alive: "alive",
  exe: "exe.txt",
  args: "args.txt",
  env: "env.bin",
};
/** A run the app never comes back to ends after this long anyway (wall clock). */
export const SUPERVISOR_CAP_MS = 24 * 3_600_000;

/** What the app wrote down when it started the supervisor. */
export interface SupervisorRecord {
  pid: number;
  platform: string;
  startedAt: string;
  timeoutMs: number;
}

/** The POSIX supervisor: `sh supervisor.sh <procDir> <capSeconds> <command> <args>…`. */
export const POSIX_SUPERVISOR = `#!/bin/sh
# PR Dashboard: keeps an agent run's session alive while the app restarts.
dir=$1; cap=$2; shift 2
inbox="$dir/inbox"
finish() { printf '%s\\n' "$1" >"$dir/exit.json.tmp" && mv -f "$dir/exit.json.tmp" "$dir/exit.json"; }
# claude's stdin is a pipe from this loop: what the app drops in the inbox, in
# order, until it asks to close it or claude is gone.
relay() {
  while :; do
    for f in "$inbox"/*.in; do
      [ -f "$f" ] || continue
      cat "$f" || exit 0
      rm -f "$f"
    done
    [ -e "$inbox/close" ] && exit 0
    [ -e "$dir/code" ] && exit 0
    [ -s "$dir/claude.pid" ] && ! kill -0 "$(cat "$dir/claude.pid")" 2>/dev/null && exit 0
    sleep 0.2
  done
}
(
  relay | "$@" >>"$dir/out.jsonl" 2>>"$dir/err.log" &
  echo $! >"$dir/claude.pid"
  wait $!
  echo $? >"$dir/code.tmp" && mv -f "$dir/code.tmp" "$dir/code"
) &
# Why it killed: "kill" when the app asked (inbox/kill), "cap" when its own cap ran out.
killed=0; reason=; n=0; limit=$((cap * 5))
while [ ! -e "$dir/code" ]; do
  n=$((n + 1))
  if [ $killed = 0 ] && [ -s "$dir/claude.pid" ]; then
    if [ -e "$inbox/kill" ]; then reason=kill; elif [ $n -ge $limit ]; then reason=cap; fi
    if [ -n "$reason" ]; then
      kill -TERM "$(cat "$dir/claude.pid")" 2>/dev/null
      killed=1
    fi
  fi
  [ $((n % 10)) = 1 ] && : >"$dir/alive"
  sleep 0.2
done
if [ $killed = 1 ]; then
  finish "{\\"code\\":$(cat "$dir/code"),\\"killed\\":true,\\"reason\\":\\"$reason\\"}"
else
  finish "{\\"code\\":$(cat "$dir/code"),\\"killed\\":false}"
fi
`;

/**
 * The Windows supervisor, Windows PowerShell 5.1 (.NET Framework): the
 * program and its command line come from exe.txt and args.txt, so nothing is
 * quoted twice. Bytes in and out as they are — PowerShell's own encodings are
 * the console's code page.
 */
export const WINDOWS_SUPERVISOR = `$ErrorActionPreference = 'Stop'
$dir = $args[0]
$capMs = [double]$args[1]
$inbox = [IO.Path]::Combine($dir, 'inbox')
$utf8 = [Text.UTF8Encoding]::new($false)
$errLog = [IO.Path]::Combine($dir, 'err.log')
function Finish([string]$json) {
  $tmp = [IO.Path]::Combine($dir, 'exit.json.tmp')
  [IO.File]::WriteAllText($tmp, $json, $utf8)
  [IO.File]::Move($tmp, [IO.Path]::Combine($dir, 'exit.json'))
}
# Ends claude and every process it started (its Bash and tool processes): taskkill /T walks the
# tree by parent process. Process.Kill() alone ends claude.exe only - the fallback when taskkill
# can't start or doesn't end it.
function KillTree($proc) {
  try {
    $root = $env:SystemRoot
    if (-not $root) { $root = 'C:\\Windows' }
    $tk = [Diagnostics.ProcessStartInfo]::new([IO.Path]::Combine($root, 'System32', 'taskkill.exe'), '/PID ' + $proc.Id + ' /T /F')
    $tk.UseShellExecute = $false
    $tk.CreateNoWindow = $true
    $k = [Diagnostics.Process]::Start($tk)
    if (-not $k.WaitForExit(15000)) { try { $k.Kill() } catch { } }
  } catch { }
  try { if (-not $proc.WaitForExit(2000)) { $proc.Kill() } } catch { }
}
try {
  $psi = [Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = [IO.File]::ReadAllText([IO.Path]::Combine($dir, 'exe.txt'), $utf8)
  $psi.Arguments = [IO.File]::ReadAllText([IO.Path]::Combine($dir, 'args.txt'), $utf8)
  $psi.WorkingDirectory = [Environment]::CurrentDirectory
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $envFile = [IO.Path]::Combine($dir, 'env.bin')
  if ([IO.File]::Exists($envFile)) {
    $raw = [IO.File]::ReadAllText($envFile, $utf8)
    try { [IO.File]::Delete($envFile) } catch { }
    $psi.EnvironmentVariables.Clear()
    foreach ($kv in $raw.Split([char]0)) { $i = $kv.IndexOf('='); if ($i -gt 0) { $psi.EnvironmentVariables[$kv.Substring(0, $i)] = $kv.Substring($i + 1) } }
  }
  $p = [Diagnostics.Process]::Start($psi)
} catch {
  try { [IO.File]::AppendAllText($errLog, $_.Exception.Message, $utf8) } catch { }
  Finish '{"code":null,"killed":false}'
  exit 1
}
[IO.File]::WriteAllText([IO.Path]::Combine($dir, 'claude.pid'), [string]$p.Id, $utf8)
$share = [IO.FileShare]([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
$out = [IO.FileStream]::new([string][IO.Path]::Combine($dir, 'out.jsonl'), [IO.FileMode]::Append, [IO.FileAccess]::Write, $share, [int]1)
$err = [IO.FileStream]::new([string]$errLog, [IO.FileMode]::Append, [IO.FileAccess]::Write, $share, [int]1)
$t1 = $p.StandardOutput.BaseStream.CopyToAsync($out)
$t2 = $p.StandardError.BaseStream.CopyToAsync($err)
$stdin = $p.StandardInput.BaseStream
$closed = $false
$killed = $false
$reason = ''
$deadline = [DateTime]::UtcNow.AddMilliseconds($capMs)
$n = 0
while (-not $p.HasExited) {
  try {
    $files = [IO.Directory]::GetFiles($inbox, '*.in')
    [Array]::Sort($files, [StringComparer]::Ordinal)
    foreach ($f in $files) {
      if (-not $closed) { try { $b = [IO.File]::ReadAllBytes($f); $stdin.Write($b, 0, $b.Length); $stdin.Flush() } catch { } }
      try { [IO.File]::Delete($f) } catch { }
    }
    if (-not $closed -and [IO.File]::Exists([IO.Path]::Combine($inbox, 'close'))) { try { $stdin.Close() } catch { }; $closed = $true }
    if (-not $killed) {
      # Why it kills: 'kill' when the app asked (inbox/kill), 'cap' when its own cap ran out.
      if ([IO.File]::Exists([IO.Path]::Combine($inbox, 'kill'))) { $reason = 'kill' } elseif ([DateTime]::UtcNow -gt $deadline) { $reason = 'cap' }
      if ($reason) { KillTree $p; $killed = $true }
    }
    if (($n % 10) -eq 0) { [IO.File]::WriteAllText([IO.Path]::Combine($dir, 'alive'), '', $utf8) }
  } catch { }
  $n++
  [Threading.Thread]::Sleep(200)
}
$p.WaitForExit()
try { [void]$t1.Wait(10000) } catch { }
try { [void]$t2.Wait(10000) } catch { }
try { $out.Dispose() } catch { }
try { $err.Dispose() } catch { }
$code = [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$p.ExitCode), 0)
$k = 'false'
if ($killed) { $k = 'true,"reason":"' + $reason + '"' }
# {"code":N,"killed":false} or {"code":N,"killed":true,"reason":"kill"|"cap"}
Finish ('{"code":' + $code + ',"killed":' + $k + '}')
`;

/**
 * One argument of a Windows command line, quoted the way CommandLineToArgvW
 * and the C runtime read it back (the rule libuv's `quote_cmd_arg` follows):
 * backslashes double only before a quote or the closing quote.
 */
export function quoteWindowsArg(arg: string): string {
  if (arg === "") return '""';
  if (!/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      slashes += 1;
      continue;
    }
    if (ch === '"') {
      out += `${"\\".repeat(slashes * 2 + 1)}"`;
    } else {
      out += `${"\\".repeat(slashes)}${ch}`;
    }
    slashes = 0;
  }
  return `${out}${"\\".repeat(slashes * 2)}"`;
}

/**
 * The program on PATH, by its full path: absolute PATH entries only — a
 * relative one, or the working folder Windows would search first, could be a
 * file the PR's branch carries. Windows takes an .exe or .com only, as Node's
 * own spawn does: a .cmd would run through cmd.exe, which reads a prompt's
 * characters as its own syntax. Null when there is none.
 */
export function findOnPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const win = platform === "win32";
  const pathVar = win ? (Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "") : (env.PATH ?? "");
  const p = win ? path.win32 : path.posix;
  const names = win ? [".exe", ".com"].map((ext) => (name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`)) : [name];
  for (const dir of pathVar.split(win ? ";" : ":")) {
    const d = dir.trim().replace(/^"(.*)"$/, "$1");
    if (!d || !p.isAbsolute(d)) continue;
    for (const n of names) {
      const file = p.join(d, n);
      try {
        const st = fs.statSync(file);
        if (!st.isFile()) continue;
        if (!win) fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        // Not here.
      }
    }
  }
  return null;
}

/** The PowerShell bootstrap: the script read from its file — `-File` is subject to the execution policy, a script block is not. */
export function windowsSupervisorArgs(procDir: string, capMs: number): string[] {
  const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const script = `${procDir}${procDir.includes("\\") ? "\\" : "/"}supervisor.ps1`;
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `& ([ScriptBlock]::Create([IO.File]::ReadAllText(${lit(script)}))) ${lit(procDir)} ${Math.round(capMs)}`];
}

/** The run's environment as the Windows supervisor reads it: NAME=value pairs, NUL between them. */
export function windowsEnvBlock(env: NodeJS.ProcessEnv): string {
  return Object.entries(env)
    .filter(([k, v]) => v !== undefined && k !== "" && !k.includes("=") && !k.includes("\0") && !String(v).includes("\0"))
    .map(([k, v]) => `${k}=${v}`)
    .join("\0");
}

/** What `Win32_Process.Create` printed: "<return value> <pid>". */
export function parseWmiCreate(out: string): { pid: number } | { error: string } {
  const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(out);
  if (!m) return { error: `WMI gave no process: ${out.trim().slice(0, 200) || "no answer"}` };
  if (m[1] !== "0") return { error: `WMI refused to start the supervisor (Win32_Process.Create returned ${m[1]})` };
  return { pid: Number(m[2]) };
}

/** Plain .NET through [wmiclass], no cmdlet: a PowerShell 7 PSModulePath can't break it. The line comes in the environment. */
const WMI_CREATE = `$si = ([wmiclass]'Win32_ProcessStartup').CreateInstance(); $si.ShowWindow = 0; $r = ([wmiclass]'Win32_Process').Create($env:PRD_LINE, $env:PRD_CWD, $si); [Console]::Out.Write([string]$r.ReturnValue + ' ' + [string]$r.ProcessId)`;

/** Asynchronous: WMI can take seconds to answer, and the app's main thread must not wait for it. */
function wmiCreate(line: string, cwd: string, env: NodeJS.ProcessEnv, powershell: string): Promise<WmiResult> {
  return new Promise((resolve) => {
    execFile(
      powershell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WMI_CREATE],
      { env: { ...env, PRD_LINE: line, PRD_CWD: cwd }, encoding: "utf8", windowsHide: true, timeout: 30_000 },
      (err, out) => resolve(err && !String(out ?? "").trim() ? { error: err.message } : parseWmiCreate(String(out ?? ""))),
    );
  });
}
type WmiResult = { pid: number } | { error: string };

export interface DetachedOptions {
  /** Windows: starts the supervisor's command line through WMI; a test stands in. */
  wmiCreate?: (line: string, cwd: string, env: NodeJS.ProcessEnv, powershell: string) => Promise<{ pid: number } | { error: string }>;
  platform?: NodeJS.Platform;
  /** The POSIX shell the supervisor runs in; `/bin/sh` by default (a test runs it under dash too). */
  shell?: string;
  /** Starts the supervisor; a test stands in. */
  spawn?: (file: string, args: string[], opts: SpawnOptions) => ChildProcess;
  /** The session's program: claude found on PATH by default; a test's stand-in (a node script). */
  command?: { file: string; args: string[] };
  /** How often the app reads the run's output. */
  pollMs?: number;
  /** Whether the process `pid` is alive. */
  alive?: (pid: number) => boolean;
  /** The command line of process `pid` — its identity — or null when it can't be read. */
  commandLine?: (pid: number) => Promise<string | null>;
  capMs?: number;
  now?: () => number;
  /** The step of a run's awake-time limit (`awakeDeadline`); 30 s by default. */
  stepMs?: number;
  /** Ends an orphaned claude (`endOrphanedClaude`): SIGTERM then SIGKILL, or `taskkill /T /F` on Windows; a test stands in. */
  kill?: (pid: number) => Promise<void>;
  /** How long a SIGTERM gets before SIGKILL. */
  killGraceMs?: number;
}

const defaultAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // Gone — or EPERM, someone else's process: no supervisor of ours, which runs as you.
    return false;
  }
};

/**
 * The Windows command-line read: [wmisearcher], no cmdlet — nothing to load
 * from a PSModulePath. Its output is UTF-8: with stdout redirected, Windows
 * PowerShell 5.1 writes in the OEM code page, which execFile would read as
 * UTF-8, and a userData path with a letter outside ASCII would never match.
 * The setter is tried only: with no console it may throw, and the read then
 * goes on as before.
 */
export function windowsCommandLineScript(pid: number): string {
  return `try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch { }; foreach ($p in ([wmisearcher]'SELECT CommandLine FROM Win32_Process WHERE ProcessId=${Math.trunc(pid)}').Get()) { [Console]::Out.Write([string]$p.CommandLine) }`;
}

/**
 * A process's command line — its identity, since pids are reused: `ps` on
 * macOS and Linux; on Windows Win32_Process through [wmisearcher] in Windows
 * PowerShell 5.1, its output UTF-8 (`windowsCommandLineScript`). Null when it
 * can't be read.
 */
export function readCommandLine(pid: number, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    const done = (err: Error | null, out: string) => resolve(err ? null : out.trim());
    if (platform === "win32") {
      const ps = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const env = { ...process.env };
      delete env.PSModulePath;
      execFile(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsCommandLineScript(pid)], { env, windowsHide: true, timeout: 20_000, encoding: "utf8" }, (err, out) =>
        done(err, String(out)),
      );
    } else {
      execFile("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)], { timeout: 10_000 }, (err, out) => done(err, String(out)));
    }
  });
}

/** Whether a claude command line is this session's: it names it with `--session-id <id>` or `--resume <id>`. */
export function claudeNamesSession(cmd: string, sessionId: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return false;
  return new RegExp(`(?:^|\\s)"?--(?:session-id|resume)"?(?:\\s+|=)"?${sessionId}"?(?=\\s|$)`).test(cmd);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function defaultKill(platform: NodeJS.Platform, alive: (pid: number) => boolean, graceMs: number): (pid: number) => Promise<void> {
  if (platform === "win32") {
    return (pid) =>
      new Promise((resolve) => {
        const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
        execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 20_000 }, () => resolve());
      });
  }
  return async (pid) => {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
    for (let waited = 0; waited < graceMs; waited += 100) {
      await sleep(100);
      if (!alive(pid)) return;
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone meanwhile.
    }
  };
}

/**
 * Ends the run's claude directly when its supervisor can't: a supervisor gone
 * leaves claude behind — on POSIX the background subshell that runs it
 * outlives the sh, on Windows claude.exe outlives PowerShell — and nothing
 * then reads `inbox/kill`. The session is resumed in the same folder next, so
 * a claude still working there would be a second session beside it.
 *
 * Only a process that is this run's claude: `claude.pid` alive and its
 * command line naming the session (`claudeNamesSession`). A pid reused by
 * another program, or a command line that can't be read, is left alone.
 * True when it was ended.
 */
export async function endOrphanedClaude(procDir: string, sessionId: string | undefined, opts: DetachedOptions = {}): Promise<boolean> {
  if (!sessionId) return false;
  let pid: number;
  try {
    pid = Number(fs.readFileSync(path.join(procDir, "claude.pid"), "utf8").trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const alive = opts.alive ?? defaultAlive;
  if (!alive(pid)) return false;
  const platform = opts.platform ?? process.platform;
  let cmd: string | null;
  try {
    cmd = await (opts.commandLine ?? ((p: number) => readCommandLine(p, platform)))(pid);
  } catch {
    cmd = null;
  }
  if (cmd === null || !claudeNamesSession(cmd, sessionId)) return false;
  await (opts.kill ?? defaultKill(platform, alive, opts.killGraceMs ?? 3_000))(pid);
  return true;
}

function writeAtomic(file: string, text: string): void {
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

let inboxSeq = 0;
/** One message for claude's stdin, after every one before it (names sort by time, then by a counter). */
export function sendToRun(procDir: string, text: string, now: number = Date.now()): void {
  inboxSeq = (inboxSeq + 1) % 1_000_000;
  const name = `${String(now).padStart(15, "0")}-${String(process.pid).padStart(8, "0")}-${String(inboxSeq).padStart(6, "0")}.in`;
  writeAtomic(path.join(procDir, F.inbox, name), text);
}

/** Asks the supervisor to close claude's stdin, or to end claude. */
export function requestRun(procDir: string, what: "close" | "kill"): void {
  try {
    fs.writeFileSync(path.join(procDir, F.inbox, what), "");
  } catch {
    // The folder is gone: so is the run.
  }
}

/**
 * Deletes the run's environment (`env.bin`, Windows) that a supervisor that never started will
 * not read and delete: it may carry tokens, and mode 0600 means nothing on Windows.
 */
export function discardRunEnv(procDir: string): void {
  try {
    fs.rmSync(path.join(procDir, F.env), { force: true });
  } catch {
    // Best effort: the resume wipes proc anyway.
  }
}

export function readSupervisor(procDir: string): SupervisorRecord | null {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(procDir, F.supervisor), "utf8")) as Partial<SupervisorRecord>;
    if (typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid <= 0) return null;
    return { pid: r.pid, platform: String(r.platform ?? ""), startedAt: String(r.startedAt ?? ""), timeoutMs: typeof r.timeoutMs === "number" ? r.timeoutMs : 0 };
  } catch {
    return null;
  }
}

interface ExitRecord {
  code: number | null;
  killed: boolean;
  /** Why the supervisor killed: the app asked ("kill"), or its cap ran out ("cap"). None from a supervisor before it. */
  reason?: "kill" | "cap";
}
function readExit(procDir: string): ExitRecord | null {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(procDir, F.exit), "utf8")) as { code?: unknown; killed?: unknown; reason?: unknown };
    const reason = r.reason === "kill" || r.reason === "cap" ? r.reason : undefined;
    return { code: typeof r.code === "number" ? r.code : null, killed: r.killed === true, ...(reason ? { reason } : {}) };
  } catch {
    return null;
  }
}

/**
 * Whether a supervisor's kill ends the run as timed out: its own cap, or a kill this follower
 * never asked for — asked before a restart (the time limit, then a Restart before exit.json),
 * or by nobody it knows. Either way the run was meant to end, not to be cut short and resumed.
 * A kill the follower asked for (Stop, its time limit) keeps what it set; a supervisor from
 * before `reason` keeps the old reading.
 */
export function killEndsAsTimeout(rec: ExitRecord, asked: boolean): boolean {
  if (!rec.killed) return false;
  return rec.reason === "cap" || (rec.reason === "kill" && !asked);
}

/** An exit record as Node reports a child's end: a POSIX shell's 128+N is signal N. */
export function exitOf(rec: ExitRecord, platform: NodeJS.Platform): { exitCode: number | null; signal: NodeJS.Signals | null } {
  if (rec.code === null) return { exitCode: null, signal: null };
  if (platform !== "win32" && rec.code > 128 && rec.code < 128 + 65) {
    const n = rec.code - 128;
    const name = Object.entries(os.constants.signals).find(([, v]) => v === n)?.[0];
    if (name) return { exitCode: null, signal: name as NodeJS.Signals };
  }
  // Windows: what Node says of a child it killed (TerminateProcess) — the app's Stop and time limit.
  if (platform === "win32" && rec.killed) return { exitCode: null, signal: "SIGTERM" };
  return { exitCode: rec.code, signal: null };
}

function readAwake(procDir: string): number {
  try {
    const n = (JSON.parse(fs.readFileSync(path.join(procDir, F.awake), "utf8")) as { awakeMs?: unknown }).awakeMs;
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function tailOf(file: string, max = 8_000): string {
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, "r");
    try {
      const len = Math.min(st.size, max * 4);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      return buf.toString("utf8").slice(-max);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

interface FollowInit {
  procDir: string;
  /** The supervisor's pid; null while a Windows launch is still under way (`launch`), or when unknown. */
  pid: number | null;
  /** A Windows launch through WMI still under way: its pid when it comes, or why it failed. */
  launch?: Promise<WmiResult>;
  timeoutMs: number;
  awakeMs: number;
  /** Read the output written so far without telling: a run taken up again after a restart. */
  replay: boolean;
  /** The supervisor never started: the run ends with this. */
  spawnError?: string;
}

/**
 * The app's side of a detached run: reads its output as it grows (the same
 * fold as a child's stdout), writes what goes to its stdin, keeps its time
 * limit in awake time — carried over a restart through awake.json — and
 * settles `done` once the supervisor wrote how it ended, or is gone.
 */
function follow(init: FollowInit, onProgress: (p: RunProgress) => void, opts: DetachedOptions): RunHandle {
  const platform = opts.platform ?? process.platform;
  const alive = opts.alive ?? defaultAlive;
  const { procDir } = init;
  let pid = init.pid;
  const outFile = path.join(procDir, F.out);
  let progress = initialProgress();
  let offset = 0;
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let timedOut = false;
  let stopped = false;
  let ended = false;
  let detached = false;
  let inputClosed = fs.existsSync(path.join(procDir, F.inbox, "close"));

  /** Reads what was added since the last read; true when the progress changed. */
  const readNew = (): boolean => {
    let fd: number;
    try {
      fd = fs.openSync(outFile, "r");
    } catch {
      return false;
    }
    let changed = false;
    try {
      const chunk = Buffer.alloc(64 * 1024);
      for (;;) {
        const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
        if (n <= 0) break;
        offset += n;
        buf += decoder.write(chunk.subarray(0, n));
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const ev = parseStreamLine(line);
          if (ev === null) continue;
          const before = progress;
          progress = applyStreamEvent(progress, ev);
          if (progress !== before) changed = true;
          // The same rule as a child's (`endsInput`), event by event — a backlog read at once included.
          if (endsInput(before, progress) && !inputClosed) {
            inputClosed = true;
            requestRun(procDir, "close");
          }
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return changed;
  };

  const send = (text: string) => {
    if (ended || detached || inputClosed) return;
    try {
      sendToRun(procDir, text, (opts.now ?? Date.now)());
    } catch {
      // The run's folder is gone: the run ends on its own.
    }
  };
  const saveAwake = () => {
    try {
      writeAtomic(path.join(procDir, F.awake), JSON.stringify({ awakeMs: timer.awakeMs() }));
    } catch {
      // Best effort: at worst a restarted app gives the run its whole limit again.
    }
  };

  if (init.replay) readNew();

  const timer = awakeDeadline(
    init.timeoutMs,
    () => {
      timedOut = true;
      requestRun(procDir, "kill");
    },
    { elapsedMs: init.awakeMs, ...(opts.stepMs ? { stepMs: opts.stepMs } : {}), ...(opts.now ? { now: opts.now } : {}) },
  );

  let resolveDone!: (o: RunOutcome) => void;
  const done = new Promise<RunOutcome>((r) => (resolveDone = r));
  const finish = (exitCode: number | null, signal: NodeJS.Signals | null, extra: { lost?: boolean; stderr?: string } = {}) => {
    if (ended) return;
    ended = true;
    clearInterval(poll);
    timer.stop();
    saveAwake();
    const stderr = (extra.stderr ?? tailOf(path.join(procDir, F.err))).slice(-8_000);
    resolveDone({ progress, exitCode, signal, timedOut, stopped, stderr, ...(extra.lost ? { lost: true } : {}) });
  };

  /** The run's end as its supervisor wrote it. */
  const finishWith = (exit: ExitRecord) => {
    if (killEndsAsTimeout(exit, stopped || timedOut)) timedOut = true;
    const { exitCode, signal } = exitOf(exit, platform);
    finish(exitCode, signal);
  };

  let polls = 0;
  const pollMs = opts.pollMs ?? 250;
  const check = () => {
    if (ended || detached) return;
    polls += 1;
    if (readNew()) onProgress(progress);
    const exit = readExit(procDir);
    if (exit) {
      // The supervisor writes exit.json last: everything claude wrote is on disk.
      if (readNew()) onProgress(progress);
      return finishWith(exit);
    }
    // Every few seconds: the supervisor is still there.
    if (pid !== null && polls % Math.max(1, Math.round(4_000 / pollMs)) === 0 && !alive(pid)) {
      if (readNew()) onProgress(progress);
      const late = readExit(procDir);
      if (late) return finishWith(late);
      return finish(null, null, { lost: true });
    }
    if (polls % Math.max(1, Math.round(15_000 / pollMs)) === 0) saveAwake();
  };
  const poll = setInterval(check, pollMs);
  if (init.spawnError) setImmediate(() => finish(null, null, { stderr: init.spawnError }));
  else setImmediate(check);
  // The supervisor's pid, once WMI gives it: from then on its being gone is the run's loss. A
  // launch that failed ends the run as one that never started — unless the app let go meanwhile.
  void init.launch?.then((got) => {
    if ("pid" in got) pid = got.pid;
    else {
      // A timeout or an unreadable answer may still have started it: told to end its claude.
      requestRun(procDir, "kill");
      discardRunEnv(procDir);
      if (!detached) finish(null, null, { stderr: got.error });
    }
  });

  return {
    progress: () => progress,
    hint: (text) => send(userMessage(`A note from the user, sent from the app while you work: ${text}`)),
    interrupt: () => send(interruptRequest()),
    resume: (text = "The app: continue where you stopped.") => send(userMessage(text)),
    stop: () => {
      if (ended || detached) return;
      stopped = true;
      inputClosed = true;
      requestRun(procDir, "kill");
    },
    detach: () => {
      if (ended || detached) return;
      detached = true;
      clearInterval(poll);
      timer.stop();
      saveAwake();
    },
    done,
  };
}

/**
 * Starts a session under a detached supervisor in `procDir` (made afresh) and
 * follows it. The prompt is the first message in the inbox, there before the
 * supervisor starts.
 */
export function launchDetached(spec: RunSpec, procDir: string, onProgress: (p: RunProgress) => void, opts: DetachedOptions = {}): RunHandle {
  const platform = opts.platform ?? process.platform;
  const env = runEnv(spec);
  fs.rmSync(procDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(procDir, F.inbox), { recursive: true });
  sendToRun(procDir, userMessage(spec.prompt), (opts.now ?? Date.now)());
  const claude = opts.command ?? { file: findOnPath("claude", env, platform) ?? "claude", args: [] };
  const args = [...claude.args, ...buildClaudeArgs(spec)];
  const capMs = opts.capMs ?? SUPERVISOR_CAP_MS;
  const doSpawn = opts.spawn ?? spawn;
  let file: string;
  let supArgs: string[];
  let supEnv: NodeJS.ProcessEnv = env;
  if (platform === "win32") {
    fs.writeFileSync(path.join(procDir, "supervisor.ps1"), WINDOWS_SUPERVISOR);
    fs.writeFileSync(path.join(procDir, F.exe), claude.file);
    fs.writeFileSync(path.join(procDir, F.args), args.map(quoteWindowsArg).join(" "));
    // Started through WMI (below), the supervisor gets your default environment, not the
    // run's: claude's — the session's git settings among it — goes in a file it reads and deletes.
    fs.writeFileSync(path.join(procDir, F.env), windowsEnvBlock(env), { mode: 0o600 });
    file = path.join(env.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    supArgs = windowsSupervisorArgs(procDir, capMs);
    // Windows PowerShell can't load its modules with PowerShell 7's PSModulePath.
    supEnv = { ...env };
    const mp = Object.keys(supEnv).find((k) => k.toUpperCase() === "PSMODULEPATH");
    if (mp) delete supEnv[mp];
  } else {
    fs.writeFileSync(path.join(procDir, "supervisor.sh"), POSIX_SUPERVISOR);
    file = opts.shell ?? "/bin/sh";
    supArgs = [path.join(procDir, "supervisor.sh"), procDir, String(Math.ceil(capMs / 1000)), claude.file, ...args];
  }
  const record = (pid: number) => {
    const rec: SupervisorRecord = { pid, platform, startedAt: new Date((opts.now ?? Date.now)()).toISOString(), timeoutMs: spec.timeoutMs };
    try {
      writeAtomic(path.join(procDir, F.supervisor), JSON.stringify(rec));
    } catch {
      // The run's folder is gone: so is the run.
    }
  };
  if (platform === "win32") {
    // Not a child of the app: Node puts its children on Windows in a job that ends them with
    // the app, and a detached one (no console) leaves Windows PowerShell doing nothing at all
    // (checked on Windows 11, PowerShell 5.1). WMI starts it outside both, hidden — and takes
    // its time, so the handle comes back at once and the pid follows. supervisor.json is
    // written the moment it is known, followed or not (a restart meanwhile still finds the run).
    // Until then there is none: the app's own stop cuts such a run (`hasDetachedRun` is false)
    // and writes inbox/kill, which a supervisor that starts after all reads on its first look.
    const line = [file, ...supArgs].map(quoteWindowsArg).join(" ");
    let launch: Promise<WmiResult>;
    try {
      launch = (opts.wmiCreate ?? wmiCreate)(line, spec.cwd, supEnv, file).catch((e: Error) => ({ error: e.message }));
    } catch (e) {
      launch = Promise.resolve({ error: (e as Error).message });
    }
    const recorded = launch.then((got) => {
      if ("pid" in got) record(got.pid);
      return got;
    });
    return follow({ procDir, pid: null, timeoutMs: spec.timeoutMs, awakeMs: 0, replay: false, launch: recorded }, onProgress, opts);
  }
  let pid: number | null = null;
  let spawnError: string | undefined;
  try {
    const child = doSpawn(file, supArgs, { cwd: spec.cwd, env: supEnv, detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {
      // Reported by the follower: no supervisor, no exit.json, no pid alive.
    });
    child.unref();
    pid = child.pid ?? null;
    if (pid === null) spawnError = `could not start ${file}`;
  } catch (e) {
    spawnError = (e as Error).message;
  }
  if (pid !== null) record(pid);
  return follow({ procDir, pid, timeoutMs: spec.timeoutMs, awakeMs: 0, replay: false, ...(spawnError ? { spawnError } : {}) }, onProgress, opts);
}

export type AttachResult = { handle: RunHandle; state: "live" | "ended" | "lost" } | null;

/** Whether `procDir` holds a run a supervisor was started for — what a restarted app looks at. */
export function hasDetachedRun(procDir: string): boolean {
  return readSupervisor(procDir) !== null;
}

/**
 * Takes up a detached run after a restart: its output read again from the
 * start without telling (a usage reading from an hour ago must not bring back
 * a hold you let go of), then followed as if the app had never left. "ended":
 * the session ended meanwhile — exit.json says how; "lost": its supervisor is
 * gone with no word (the computer shut down, someone killed it) — `done`
 * settles at once with `lost`. Null: no supervisor was ever started here.
 *
 * The supervisor's pid alone is not proof — pids are reused — so it must be
 * alive and its command line name this very folder; when the command line
 * can't be read, the supervisor's heartbeat (`alive`, every ~2 s) must be
 * fresh.
 */
export async function attachDetached(procDir: string, onProgress: (p: RunProgress) => void, opts: DetachedOptions = {}): Promise<AttachResult> {
  const rec = readSupervisor(procDir);
  if (!rec) return null;
  const alive = opts.alive ?? defaultAlive;
  const base = { procDir, timeoutMs: rec.timeoutMs, awakeMs: readAwake(procDir), replay: true };
  if (readExit(procDir)) return { handle: follow({ ...base, pid: null }, onProgress, opts), state: "ended" };
  let ours = false;
  if (alive(rec.pid)) {
    const cmd = await (opts.commandLine ?? ((pid: number) => readCommandLine(pid, opts.platform)))(rec.pid);
    if (cmd !== null) {
      const win = (opts.platform ?? process.platform) === "win32";
      const norm = (s: string) => (win ? s.toLowerCase() : s);
      // On Windows the folder is inside a PowerShell string literal: its quotes doubled.
      ours = norm(cmd).includes(norm(win ? procDir.replace(/'/g, "''") : procDir));
    } else {
      try {
        ours = (opts.now ?? Date.now)() - fs.statSync(path.join(procDir, F.alive)).mtimeMs < 30_000;
      } catch {
        ours = false;
      }
    }
  }
  // It may have ended while we looked.
  if (readExit(procDir)) return { handle: follow({ ...base, pid: null }, onProgress, opts), state: "ended" };
  if (ours) return { handle: follow({ ...base, pid: rec.pid }, onProgress, opts), state: "live" };
  const handle = follow({ ...base, pid: null }, onProgress, opts);
  handle.detach!();
  // Settled at once: nothing more will come.
  const lost = { handle: { ...handle, done: Promise.resolve<RunOutcome>({ progress: handle.progress(), exitCode: null, signal: null, timedOut: false, stopped: false, stderr: tailOf(path.join(procDir, F.err)), lost: true }) }, state: "lost" as const };
  return lost;
}
