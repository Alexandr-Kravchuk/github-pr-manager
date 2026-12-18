import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Agent sessions run with `--restricted`, which loads none of your settings —
// and with them none of your installed plugins or ~/.claude/skills. The skills
// a prompt names are brought back one plugin at a time with `--plugin-dir`,
// found through Claude Code's own registry (~/.claude/plugins/installed_plugins.json),
// so a session gets exactly the plugins its prompt needs and no plugin hooks
// beyond them.

export interface InstalledPlugin {
  /** "creatio-development" — the part before "@marketplace". */
  name: string;
  installPath: string;
  /** The installed version, as `installed_plugins.json` records it; absent when it names none. */
  version?: string;
  /** Skill folder names under `<installPath>/skills`. */
  skills: string[];
}

function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
}

/** The user-scope plugins Claude Code has installed, newest install per plugin. Never throws. */
export function readInstalledPlugins(configDir = claudeConfigDir()): InstalledPlugin[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(configDir, "plugins", "installed_plugins.json"), "utf8"));
  } catch {
    return [];
  }
  const plugins = (raw as { plugins?: unknown })?.plugins;
  if (typeof plugins !== "object" || plugins === null) return [];
  const out: InstalledPlugin[] = [];
  for (const [id, entries] of Object.entries(plugins as Record<string, unknown>)) {
    if (!Array.isArray(entries)) continue;
    const entry = entries.find(
      (e) => typeof e === "object" && e !== null && typeof (e as { installPath?: unknown }).installPath === "string",
    ) as { installPath: string; version?: unknown } | undefined;
    if (!entry) continue;
    let skills: string[] = [];
    try {
      skills = fs
        .readdirSync(path.join(entry.installPath, "skills"), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      // A plugin without skills (hooks or MCP only) — nothing for a prompt to name.
    }
    out.push({ name: id.split("@")[0], installPath: entry.installPath, ...(typeof entry.version === "string" ? { version: entry.version } : {}), skills });
  }
  return out;
}

/**
 * The oldest creatio-development whose code review owns its verdict end to end
 * (ENG-110648): a lenient re-review may approve under `strictApprove`,
 * `strictVerdict: needs-check` ends in the skill's own question to the user,
 * a publishing run defers its event until the answers are in
 * (`deferredForQuestion`), and the meta line carries `strictverdict`.
 * PR Dashboard no longer restates those rules, so an older plugin would leave
 * a review with no verdict and no next step.
 */
export const MIN_REVIEW_PLUGIN = { name: "creatio-development", version: "1.7.254" } as const;

/** -1, 0 or 1 for two dotted numeric versions; a part that is not a number reads as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Why a code review cannot start with these plugins, or null: creatio-development
 * installed in a version older than `MIN_REVIEW_PLUGIN`. Not installed, or an
 * install the registry names no version for (a local `--plugin-dir` build), is
 * left to the session, as for any prompt's skill.
 */
export function reviewPluginError(plugins: ReadonlyArray<Pick<InstalledPlugin, "name" | "version">>): string | null {
  const { name, version } = MIN_REVIEW_PLUGIN;
  // Every scope or marketplace that installs it must meet the minimum: which one the session loads isn't known here.
  const old = plugins.find((p) => p.name === name && p.version && compareVersions(p.version, version) < 0);
  return old ? `The code review needs ${name} ${version} or later; ${old.version} is installed. Update the plugin, then start the review again.` : null;
}

/**
 * The plugins a prompt's slash commands need, and the prompt with every bare
 * `/skill` that exactly one plugin provides written as `/plugin:skill` (under
 * `--restricted` a bare name would not resolve). Commands no plugin provides
 * are left as they are — Claude Code then says so in the session.
 */
const SLASH_REF = /(^|[\s(«"'])\/([A-Za-z0-9][\w.-]*)(?::([A-Za-z0-9][\w.-]*))?/g;

/** The plugin your own skills are mounted as for one run (see `mountUserSkills`). */
export const USER_SKILLS_PLUGIN = "prd-user-skills";

/**
 * Your own skills (~/.claude/skills/<name>) a prompt names and no plugin
 * provides — `--restricted` loads none of them — copied into a plugin folder of
 * the run's own, so `--plugin-dir` brings them in like any plugin's; the
 * prompt then names them `/prd-user-skills:<name>`. Only the skills the prompt
 * names are copied.
 */
export function mountUserSkills(
  prompt: string,
  plugins: readonly InstalledPlugin[],
  mountDir: string,
  skillsDir = path.join(claudeConfigDir(), "skills"),
): { prompt: string; pluginDirs: string[] } {
  const mounted = new Set<string>();
  const out = prompt.replace(SLASH_REF, (match, lead: string, a: string, b?: string) => {
    if (b || plugins.some((p) => p.skills.includes(a))) return match;
    if (!fs.existsSync(path.join(skillsDir, a, "SKILL.md"))) return match;
    mounted.add(a);
    return `${lead}/${USER_SKILLS_PLUGIN}:${a}`;
  });
  if (mounted.size === 0) return { prompt, pluginDirs: [] };
  fs.rmSync(mountDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(mountDir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(
    path.join(mountDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: USER_SKILLS_PLUGIN, version: "0.0.0", description: "Your own skills, mounted by PR Dashboard for one PR agent run." }, null, 2),
  );
  for (const name of mounted) fs.cpSync(path.join(skillsDir, name), path.join(mountDir, "skills", name), { recursive: true });
  return { prompt: out, pluginDirs: [mountDir] };
}

/**
 * The Workflow scripts (`skills/<skill>/*.workflow.js`) of the skills a
 * resolved prompt names as `/plugin:skill`, for the run's rules. A skill such
 * as creatio-code-review says to start its workflow by name first, which
 * relies on its installer copying the script into `~/.claude/workflows` — a
 * folder `--restricted` doesn't load, so an agent run has no named workflows
 * (only Claude Code's built-in ones) and every run spent its first Workflow
 * call on "not found". With the path in its rules it starts by path at once,
 * the only way the guard lets a workflow run (`checkWorkflow`). Never throws.
 */
export function skillWorkflows(prompt: string, plugins: ReadonlyArray<Pick<InstalledPlugin, "name" | "installPath">>): string[] {
  const out = new Set<string>();
  for (const m of prompt.matchAll(SLASH_REF)) {
    const [, , plugin, skill] = m;
    if (!skill) continue;
    for (const p of plugins.filter((x) => x.name === plugin)) {
      const dir = path.join(p.installPath, "skills", skill);
      try {
        for (const f of fs.readdirSync(dir).sort()) if (f.endsWith(".workflow.js")) out.add(path.join(dir, f));
      } catch {
        // No such skill folder: nothing to name.
      }
    }
  }
  return [...out];
}

export function resolveSkillRefs(prompt: string, plugins: readonly InstalledPlugin[]): { prompt: string; pluginDirs: string[] } {
  const dirs = new Set<string>();
  const out = prompt.replace(SLASH_REF, (match, lead: string, a: string, b?: string) => {
    if (b) {
      const plugin = plugins.find((p) => p.name === a && p.skills.includes(b));
      if (plugin) dirs.add(plugin.installPath);
      return match;
    }
    const owners = plugins.filter((p) => p.skills.includes(a));
    if (owners.length !== 1) return match;
    dirs.add(owners[0].installPath);
    return `${lead}/${owners[0].name}:${a}`;
  });
  return { prompt: out, pluginDirs: [...dirs] };
}
