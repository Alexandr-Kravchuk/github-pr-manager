// The allow rule of the review-publish wrapper in the user's own Claude Code
// settings (`<claude config dir>/settings.json`, `permissions.allow`).
//
// A review session PR Dashboard launches submits its verdict through the
// wrapper (`review-publish.ts`). A terminal launch passes the rule with
// `--allowedTools`, but a Claude Desktop link carries no permissions, so
// without the rule in the user's settings Claude Code's auto mode may refuse
// the publish call. The wrapper itself is the guard — it posts only the
// events `launches.json` lists for a PR launched in the last day — so the app
// adds the rule while a publication switch is on and takes it out again when
// they are all off. It touches that one rule only: every other key and rule
// stays, and a file that is not the JSON object Claude Code expects is never
// written.

import fs from "node:fs";
import path from "node:path";

import type { PublishAllowRuleStatus } from "../shared/types";
import { withFileRetries } from "./file-retries";

/** The result of reading or editing the settings text. `text` is null when nothing changes. */
export type AllowRuleEdit = { ok: true; text: string | null } | { ok: false; error: string };

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The indentation the file already uses: its first indented key, else two spaces. */
function indentOf(body: string): string | number {
  const m = /\n([ \t]+)"/.exec(body);
  return m ? m[1] : 2;
}

/**
 * `text` (null: no file) with `add` in `permissions.allow` and every rule of
 * `remove` taken out. Key order, indentation, line endings, a byte-order mark
 * and the final newline are kept; comments can't be, since Claude Code's
 * settings are plain JSON. A text that is not a JSON object, or whose
 * `permissions` / `allow` has another shape, is refused untouched.
 */
export function editAllowRule(text: string | null, add: string | null, remove: readonly string[]): AllowRuleEdit {
  const bom = text?.startsWith("﻿") ? "﻿" : "";
  const body = text === null ? "" : text.slice(bom.length);
  let root: Json;
  if (body.trim() === "") {
    root = {};
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      // Not the parser's message: V8 quotes a piece of the file, which may hold
      // a secret from its `env`, and the error goes to main.log and the UI.
      return { ok: false, error: "not valid JSON" };
    }
    if (!isObject(parsed)) return { ok: false, error: "not a JSON object" };
    root = parsed;
  }
  if (root.permissions !== undefined && !isObject(root.permissions)) {
    return { ok: false, error: "its permissions is not an object" };
  }
  const permissions = (root.permissions as Json | undefined) ?? {};
  if (permissions.allow !== undefined && !Array.isArray(permissions.allow)) {
    return { ok: false, error: "its permissions.allow is not a list" };
  }
  const allow = (permissions.allow as unknown[] | undefined) ?? [];

  const kept = allow.filter((r) => !(typeof r === "string" && remove.includes(r) && r !== add));
  const next = add !== null && !kept.includes(add) ? [...kept, add] : kept;
  if (next.length === allow.length && next.every((r, i) => r === allow[i])) return { ok: true, text: null };

  // A missing key is added last; an existing one keeps its place.
  const out: Json = { ...root, permissions: { ...permissions, allow: next } };
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const trailing = text === null || body.trim() === "" || /\r?\n$/.test(body) ? eol : "";
  const json = JSON.stringify(out, null, indentOf(body)).replace(/\n/g, eol);
  return { ok: true, text: bom + json + trailing };
}

function readText(file: string): string | null {
  try {
    return withFileRetries(() => fs.readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/**
 * Writes through a fresh file renamed over the real one — the target of a
 * link, so a settings file kept in a dotfiles folder stays where it is —
 * keeping the old file's mode.
 */
function writeSettingsText(file: string, text: string): void {
  let target = file;
  try {
    target = fs.realpathSync.native(file);
  } catch {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  let mode = 0o600;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    // A new file.
  }
  const tmp = `${target}.prd-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode, flag: "wx" });
  try {
    // A scanner that opens the file it just saw written fails a rename for a moment.
    withFileRetries(() => fs.renameSync(tmp, target));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Reads, and with `change` edits, the rule in `file`. `change.add` is the
 * rule to have; `change.remove` the rules to take out (the wrapper's rule at
 * every folder it may live in, so a moved wrapper leaves none behind). With
 * `rule` null (no folder can hold the wrapper) nothing is read or written.
 */
export function syncPublishAllowRule(
  file: string,
  rule: string | null,
  change?: { add: boolean; remove: readonly string[] },
): PublishAllowRuleStatus {
  if (rule === null) return { rule, file, state: "unavailable" };
  let text: string | null;
  try {
    text = readText(file);
  } catch (e) {
    return { rule, file, state: "invalid", error: `Couldn't read ${file}: ${(e as Error).message}` };
  }
  const edit = editAllowRule(text, change?.add ? rule : null, change ? change.remove : []);
  if (!edit.ok) return { rule, file, state: "invalid", error: `${file} is ${edit.error}, so PR Dashboard left it as it is.` };
  if (change && edit.text !== null) {
    try {
      writeSettingsText(file, edit.text);
    } catch (e) {
      return { rule, file, state: "invalid", error: `Couldn't write ${file}: ${(e as Error).message}` };
    }
  }
  // Adding the rule to what is on disk now would change nothing: it is there.
  const now = editAllowRule(change && edit.text !== null ? edit.text : text, rule, []);
  return { rule, file, state: now.ok && now.text === null ? "present" : "absent" };
}

/**
 * What a Settings Save does to the rule. `was` / `now`: whether a publication
 * switch was on before and is on after it (`was` undefined: the old settings
 * couldn't be read). `added`: the rule the app last added (`readAddedRule`),
 * so a Save with publication left on adds it once — the first Save since the
 * app started writing it, Approve being on by default, or after the wrapper
 * moved — and never again after the user took it out by hand.
 */
export function ruleActionOnSave(
  was: boolean | undefined,
  now: boolean,
  rule: string | null,
  added: string | null,
): "add" | "remove" | null {
  if (now) return was !== true || (rule !== null && added !== rule) ? "add" : null;
  return was !== false ? "remove" : null;
}

/** The rule the app last added, from its record in `file`; null when none or unreadable. */
export function readAddedRule(file: string): string | null {
  try {
    const v = (JSON.parse(fs.readFileSync(file, "utf8")) as { added?: unknown }).added;
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

/** Records the rule the app added (null: it took the rule out). Best effort. */
export function writeAddedRule(file: string, rule: string | null): void {
  try {
    fs.writeFileSync(file, `${JSON.stringify({ added: rule })}\n`, { mode: 0o600 });
  } catch {
    // A lost record only means one more add on the next Save.
  }
}
