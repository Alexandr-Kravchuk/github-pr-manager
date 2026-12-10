/**
 * Whether a quit leaves the PR agent's runs running. An update's quit and
 * Restart PR Dashboard do — the runs live under detached supervisors
 * (`agent/detached.ts`) and the next start takes them up again — and a
 * plain Quit ends them.
 *
 * The latch is set by `before-quit-for-update` or the Restart item and read
 * by `before-quit`. Like the tray's quit latch it is reset state-based, never
 * by racing the quit pipeline: `before-quit` consumes it, and a window shown
 * again means the quit it was set for was cancelled. An update quit that is
 * aborted while the window stays hidden in the tray is not seen; the latch
 * then holds until the window is next shown.
 */
export interface QuitRunsDeps {
  /** The agent's stop; absent before the agent exists. */
  stopAgent(opts: { keepRuns: boolean }): void;
  relaunch(): void;
  quit(): void;
  log?(line: string): void;
}

export interface QuitRuns {
  /** `before-quit`: stops the agent, leaving its runs running only when an update or a Restart asked. */
  beforeQuit(): void;
  /** The native autoUpdater's `before-quit-for-update`. */
  beforeQuitForUpdate(): void;
  /** Restart PR Dashboard (the app menu): quits and starts again, leaving the runs running. */
  restart(): void;
  /** The window was shown or focused again: whatever quit was in flight was cancelled. */
  shown(): void;
  keepsRuns(): boolean;
}

export function createQuitRuns(deps: QuitRunsDeps): QuitRuns {
  let keepRuns = false;
  return {
    beforeQuit() {
      const keep = keepRuns;
      keepRuns = false;
      deps.stopAgent({ keepRuns: keep });
    },
    beforeQuitForUpdate() {
      keepRuns = true;
    },
    restart() {
      keepRuns = true;
      deps.log?.("restart from the menu: the agent's runs are left running");
      deps.relaunch();
      deps.quit();
    },
    shown() {
      keepRuns = false;
    },
    keepsRuns: () => keepRuns,
  };
}
