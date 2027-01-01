import { todayKey, yourTurnCount } from "../shared/agent-view";
import type { AgentState, PullRequest } from "../shared/types";

/** What the badge reads and drives, injected by `main.ts`. */
export interface DockBadgeDeps {
  /** GitHub PRs of the latest snapshot, or null before the first one. */
  prs(): readonly PullRequest[] | null;
  /** The agent's state; null without an agent (fixture mode). */
  agentState(): Pick<AgentState, "items" | "setAside" | "idle" | "orchestrated"> | null;
  /** macOS: the Dock icon's text, empty for none. */
  setBadge(text: string): void;
}

export interface DockBadge {
  update(): void;
  /** An ignore the snapshot doesn't carry yet: the badge follows the click at once. */
  setIgnored(prId: string, ignored: boolean): void;
}

/**
 * The number on the Dock icon: the Board's Your turn (`yourTurnCount`). It is
 * there while the window is hidden, which is when it is worth having, so it
 * never waits for the window like the pushes to the renderer do. macOS shows it
 * only while it allows the app badges (System Settings › Notifications).
 */
export function createDockBadge(deps: DockBadgeDeps): DockBadge {
  const ignored = new Map<string, boolean>();
  let shown: string | null = null;
  const update = () => {
    const prs = deps.prs();
    if (!prs) return;
    for (const p of prs) if (ignored.get(p.id) === p.isIgnored) ignored.delete(p.id);
    const state = deps.agentState();
    const count = yourTurnCount(
      prs.map((p) => (ignored.has(p.id) ? { ...p, isIgnored: ignored.get(p.id)! } : p)),
      state ?? { items: [] },
      { today: todayKey(new Date()), idle: state?.idle, orchestrated: state?.orchestrated },
    );
    const text = count > 0 ? String(count) : "";
    if (text === shown) return;
    shown = text;
    deps.setBadge(text);
  };
  return {
    update,
    setIgnored(prId, value) {
      ignored.set(prId, value);
      update();
    },
  };
}
