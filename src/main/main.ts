import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, autoUpdater as nativeAutoUpdater, BrowserWindow, clipboard, ipcMain, Menu, nativeTheme, Notification, powerMonitor, powerSaveBlocker, session, shell } from "electron";

import { agentGaveVerdict, agentNoticeTitle, agentTakesToast, agentTrayLine } from "../shared/agent-view";
import { ConfigError, defaultSettings, getGhStatus, ghHostnameFromUrl, pickAppId, resolveGhToken, toHostConfigs, toPublicConfig } from "../shared/config";
import { closePullRequest, fetchPullRequest } from "../shared/github";
import { planPolling } from "../shared/idle-gate";
import type { PollPlan } from "../shared/idle-gate";
import { setIgnored } from "../shared/ignored";
import {
  createReleaseGuard,
  hasDeliverableNotifications,
  planDelivery,
  runNotifyCycle,
} from "../shared/notify";
import { markSeen } from "../shared/state";
import { createQuitRuns } from "./quit-runs";
import { fetchReviewReadiness, inaccessibleReadiness } from "../shared/review-readiness";
import type {
  AgentAction,
  AgentActionResult,
  AgentState,
  ClaudeGroupLaunchResult,
  ClaudeLaunchResult,
  ClaudeSessionInfo,
  ConfigResult,
  DataCopy,
  FocusClaudeSessionResult,
  DashboardResponse,
  DashboardResult,
  GhStatus,
  JiraHealth,
  JiraStatus,
  PullRequest,
  ReviewReadiness,
  SaveSettingsResult,
  Settings,
  WeatherLocateResult,
  WeatherStatus,
  PublishAllowRuleStatus,
} from "../shared/types";
import { loadAppIcon } from "./app-icon";
import { createAgent, type Agent, type AgentNotice } from "./agent";
import { hasCommand } from "./command-path";
import { findCheckout, launchClaude, launchGroup, resumeClaudeSession, type ReviewPublisher } from "./claude-launch";
import { prepareReviewPublisher, reviewPublishRoots, reviewPublishWrapperPath } from "./review-publish";
import { claudeConfigDir, createClaudeSessionScanner } from "./claude-sessions";
import { readAddedRule, ruleActionOnSave, syncPublishAllowRule, writeAddedRule } from "./claude-allow-rule";
import { ensureCliPath } from "./cli-path";
import { devUserDataDir, isInstalledBuild, seedDevUserData } from "./dev-user-data";
import { findDataCopies } from "./data-copy";
import { diag, initDiagLog, pollDiag } from "./diag-log";
import { createKeepAwake } from "./keep-awake";
import { clearJiraCaches, deleteTask, fetchTaskInfo, transitionTask } from "../shared/jira";
import { shouldNotifyJiraAuth } from "../shared/jira-health";
import type { CloseStaleResult, JiraTaskInfo } from "../shared/stale";
import { buildJiraEnricher, getJiraStatus, getJiraToken, setJiraToken } from "./jira-store";
import {
  createUpsourceSource,
  getUpsourceStatus,
  getUpsourceToken,
  setUpsourceToken,
  type UpsourceSource,
} from "./upsource";
import { createTaskPrSource } from "./task-prs";
import { githubOnly } from "../shared/upsource";
import { canInstallPublishAllowRule, publishAllowRule } from "../shared/claude-launch";
import { closeStale, staleJiraTask, type StaleCloseDeps } from "./stale-close";
import { getTwgStatus, openTwgLogin } from "./twg";
import { createTwgStatusCache } from "../shared/jira-twg";
import {
  validateClipboardText,
  validateCloseStaleOptions,
  validateExternalUrl,
  validateIgnoredArgs,
  validateJiraStatusMode,
  validateJiraToken,
  validateUpsourceToken,
  validateAgentAction,
  validateClaudeKind,
  validateDiagramsChecked,
  validateInTerminal,
  validateCloneConsent,
  validateGroupLaunchArgs,
  validateClaudeSessionId,
  validatePrId,
  validateSeenItems,
  validateUiStyle,
  validateViewMode,
  validateThemePreference,
} from "./ipc-validation";
import { loginItemSettingsFor, staleLoginItemsFor, startsInTray, wasLaunchedAtLogin } from "./login-launch";
import { createDockBadge } from "./dock-badge";
import { createMenuActions, installAppMenu, markViewMode } from "./menu";
import { isMockMode, mockPollerOverrides } from "./mock";
import { Poller } from "./poller";
import { acquireSingleInstanceLock, createWindowReadyGate } from "./single-instance";
import { createWindowStateSaver, loadWindowState, windowOptionsFrom } from "./window-state";
import { createAltTap, titleBarOptions, windowsOverlay } from "./title-bar";
import { createTrayController } from "./tray";
import {
  acknowledgeVersion,
  ignoredStatePath,
  loadWhatsNewRecord,
  saveWhatsNewRecord,
  loadStyleOfferRecord,
  saveStyleOfferRecord,
  loadSettings,
  persistSettings,
  seenStatePath,
  settingsPath,
} from "./settings";
import { checkForUpdatesNow, initAutoUpdater, setAutoUpdateEnabled } from "./updater";
import { whatsNewFor } from "../shared/whats-new";
import { styleOfferAtStart } from "../shared/style-offer";
import { createWeatherService } from "./weather";
import { FULL_MOTION_SWITCH, shouldForceMotion } from "./windows-motion";
import { locate } from "./locate";
import { forgetLocation, readSavedLocation, saveLocation } from "./weather-location";

// Chromium takes its switches only before `ready`.
if (shouldForceMotion(process.platform)) app.commandLine.appendSwitch(FULL_MOTION_SWITCH);

/**
 * False for a build run from source or from a packaging folder's
 * `win-unpacked` (see dev-user-data.ts). Such a build keeps its data apart and
 * leaves the installed app's launch-at-login entry and updates alone.
 */
const installedApp = isInstalledBuild({
  isPackaged: app.isPackaged,
  platform: process.platform,
  execPath: process.execPath,
  productName: app.getName(),
});

// First thing at load: the single-instance lock below and every file under
// userData follow the folder set here, and Electron takes a new userData only
// before `ready`.
if (!installedApp) {
  const releaseDir = app.getPath("userData");
  const devDir = devUserDataDir(releaseDir);
  try {
    const seeded = seedDevUserData(releaseDir, devDir);
    if (seeded.length) console.log("[main] dev data folder seeded from the installed app:", seeded.join(", "));
  } catch (e) {
    console.error("[main] could not seed the dev data folder:", e);
  }
  app.setPath("userData", devDir);
}
initDiagLog(app.getPath("userData"));

let mainWindow: BrowserWindow | null = null;
let poller: Poller | null = null;
/** Upsource reviews, read in the background (null in fixture mode). */
let upsourceSource: UpsourceSource | null = null;
/** The PR agent; null in fixture mode (PRD_MOCK), where it would act on fake PRs. */
let agent: Agent | null = null;
let agentPushTimer: NodeJS.Timeout | null = null;
/** A packaged app's copy of the data folder, looked up once at start (data-copy.ts). */
let dataCopy: DataCopy | null = null;
/** Whether this run shows the one-time "Try a new look" card (shared/style-offer.ts). */
let styleOffer = false;

/**
 * Pushes the agent's state at most every 250 ms — a run reports a step per
 * tool call — and only to a visible window, like the snapshots; the renderer
 * pulls `agent:get` again when it is shown.
 */
function scheduleAgentPush(): void {
  if (agentPushTimer) return;
  agentPushTimer = setTimeout(() => {
    agentPushTimer = null;
    // The tray shows the agent hidden or not — a hidden window is when it matters.
    updateTrayAgent();
    updateKeepAwake();
    dockBadge.update();
    if (agent && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      sendToRenderer("agent-state", agent.getState());
    }
  }, 250);
}
/**
 * Asks the OS not to sleep while an agent run works — on 2026-11-26 six runs
 * started in a short wake from Modern Standby froze with the system and lost
 * their reviews. The decision is `createKeepAwake` (keep-awake.ts): mains power
 * and the setting on, released as soon as no run works.
 */
const keepAwake = createKeepAwake({
  start: () => powerSaveBlocker.start("prevent-app-suspension"),
  stop: (id) => powerSaveBlocker.stop(id),
  onBattery: () => powerMonitor.isOnBatteryPower(),
  setting: () => loadSettings().agent.keepAwake,
  log: diag,
});
function updateKeepAwake(): void {
  keepAwake.update(Boolean(agent && agent.getState().running.length > 0));
}
/** The Board's Your turn on the Dock icon; only macOS has one. */
const dockBadge = createDockBadge({
  prs: () => githubSnapshot()?.pullRequests ?? null,
  agentState: () => agent?.getState() ?? null,
  setBadge: (text) => app.dock?.setBadge(text),
});
let systemSuspended = false;
/**
 * Whether a quit leaves the agent's runs running: an update's quit and
 * Restart PR Dashboard do, a plain Quit ends them (`quit-runs.ts`).
 */
const quitRuns = createQuitRuns({
  stopAgent: (opts) => agent?.stop(opts),
  relaunch: () => app.relaunch(),
  quit: () => app.quit(),
  log: diag,
});

// Signals the first time createWindow() assigns mainWindow. The second-instance
// handler's deferred focus waits on THIS — a window actually existing — rather
// than app.whenReady(), because the two are distinct events: whenReady can
// resolve while mainWindow is still null. See single-instance.ts (the gate is
// factored out so the full deferred-focus timeline is unit-testable).
const windowGate = createWindowReadyGate();

/**
 * Previous PR set seen by the notifier — for transition diffing. Null until the
 * first snapshot, which only establishes the baseline (fires nothing).
 */
let prevNotifyPrs: PullRequest[] | null = null;

/**
 * The idle gate handed to the poller: how hard this tick should hit the network.
 * The suspend / no-window branches, the notifications-aware "hidden window"
 * carve-out and the input-idle freshness ramp all live in the pure
 * `planPolling` (unit-tested); this only samples the live Electron state and
 * feeds it in. `wake()` (focus/resume) forces a full-cadence fetch regardless.
 *
 * A hidden/minimized window does not park polling when a notification could
 * actually reach the user — otherwise the notifier can never observe a
 * transition while the window is out of sight, which is exactly when the user
 * relies on it. "Could actually reach" comes from `hasDeliverableNotifications`,
 * not the bare `notifications.enabled` toggle: `enabled` with every event type
 * or both delivery channels off can never fire a toast, and keeping the poll
 * loop alive for that state would spend budget for nothing. Budget is otherwise
 * bounded by per-host spacing, the cold-host floor, the no-change backoff, the
 * presence ramp and the cheap REST detector.
 *
 * Takes the `settings` the poller already loaded this tick instead of reading
 * `settings.json` again: `Poller.tick()` loads and validates it at the top of
 * every tick and returns early via `emitConfigError` if that throws, so a second
 * read here would be duplicate synchronous I/O on the main thread and its error
 * branch would be unreachable. Both native-touching inputs
 * (`getSystemIdleTime`, `Notification.isSupported`) are passed as thunks for the
 * same reason — the parking branches inside `planPolling` decide without paying
 * for either.
 */
function planDashboardPoll(settings: Settings): PollPlan {
  const win = mainWindow;
  const hasWindow = Boolean(win && !win.isDestroyed());

  return planPolling({
    systemSuspended,
    hasWindow,
    // Verified against Electron's win32 semantics (minimize + hide-to-taskbar).
    // The macOS equivalents — Cmd+H, moving the window to another Space, and
    // native full-screen — are not yet manually confirmed to resolve
    // `isMinimized()`/`isVisible()` the same way; the failure direction is safe
    // (we'd keep polling, never miss a toast), but a macOS pass is still owed.
    windowHidden: hasWindow && (win!.isMinimized() || !win!.isVisible()),
    systemIdleSeconds: () => {
      try {
        return powerMonitor.getSystemIdleTime();
      } catch {
        /* getSystemIdleTime can be unavailable on some platforms — treat as active */
        return null;
      }
    },
    notificationsActionable: () =>
      hasDeliverableNotifications(settings.notifications, Notification.isSupported()),
    // The agent acts on what the poll sees, tray-hidden or not.
    agentActive: () => agent?.isActive() ?? false,
  });
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

/**
 * The agent's diagrams are parsed in the renderer: a flowchart needs a DOM, and
 * the window — hidden in the tray or not — is the only browser at hand. Only
 * the sources go over and one yes/no per source comes back, so what is posted
 * stays main's own text. No window, or no answer in time: null, and nothing is
 * posted unchecked.
 */
const diagramChecks = new Map<string, (results: boolean[]) => void>();
function checkMermaid(sources: string[]): Promise<boolean[] | null> {
  const win = mainWindow;
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return Promise.resolve(null);
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      diagramChecks.delete(requestId);
      resolve(null);
    }, 20_000);
    diagramChecks.set(requestId, (results) => {
      clearTimeout(timer);
      diagramChecks.delete(requestId);
      resolve(results.length === sources.length ? results : null);
    });
    win.webContents.send("agent-check-diagrams", { requestId, sources });
  });
}

/** Brings the window back to the foreground (from minimized / hidden / behind). */
function focusMainWindow(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/**
 * The tray icon plus the close/quit state that hangs off it. Owning both in one
 * place is what keeps "the close button hides" and "a tray icon exists" from
 * drifting apart; `tray.ts` holds the logic so it is unit-testable against a
 * mocked Electron, and this module only supplies the live window/app actions.
 */
const trayController = createTrayController({
  open: () => focusMainWindow(),
  quit: () => app.quit(),
  hide: () => hideMainWindow(),
  showAgent: () => showAgent(),
  toggleAgentPause: () => {
    if (!agent) return;
    void agent.act({ type: agent.getState().paused ? "resumeAgent" : "pauseAgent" }).then((res) => {
      if (!res.ok) console.warn(`[agent] ${res.error}`);
    });
  },
});

/** The tray's "Show agent": the window, with the agent's popover open (the Board when the header chip is off). */
function showAgent(): void {
  focusMainWindow();
  sendToRenderer("agent-open-companion", null);
}

/** The agent's line in the tray, as Settings › Agent › Companion asks; null while the agent is off. */
function updateTrayAgent(): void {
  const s = agent?.getState();
  trayController.setAgent(s && s.enabled && s.trayState ? { line: agentTrayLine(s), paused: s.paused } : null);
}

/**
 * Hides the window for close-to-tray. A macOS window in native full-screen
 * must leave full-screen first — hiding it directly is a long-standing
 * Electron/macOS trap that can strand the user on an empty Space.
 */
function hideMainWindow(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (win.isFullScreen()) {
    win.once("leave-full-screen", () => {
      if (!win.isDestroyed()) win.hide();
    });
    win.setFullScreen(false);
  } else {
    win.hide();
  }
}

/**
 * Shown notifications, retained until the OS is done with them. Electron can
 * garbage-collect a `Notification` while its toast is still on screen, which
 * drops the pending `click` event — so we hold a reference until it closes.
 */
const liveNotifications = new Set<Notification>();

/** How long to retain a Notification with no click/close/failed before force-releasing it. */
const NOTIFICATION_RELEASE_MS = 60_000;

/** Shows one native OS notification; `onClick` runs when the user clicks it. */
function showOsNotification(title: string, body: string, silent: boolean, onClick: () => void): void {
  const n = new Notification({ title, body, silent });
  // One-shot release shared across click/close/failed plus a safety-net timer
  // (some OS/Electron combos expire a toast without emitting any event, which
  // would otherwise retain the reference for the process lifetime). The dedup +
  // safety-net logic is extracted to `createReleaseGuard` so it unit-tests.
  const release = createReleaseGuard(
    {
      onRelease: () => liveNotifications.delete(n),
      setTimer: (fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return { clear: () => clearTimeout(t) };
      },
    },
    NOTIFICATION_RELEASE_MS,
  );
  // Release on click too: some OS/versions fire `click` without a later `close`,
  // which would otherwise retain every clicked toast for the process lifetime.
  n.on("click", () => {
    try {
      onClick();
    } finally {
      release();
    }
  });
  n.on("close", release);
  n.on("failed", release);
  liveNotifications.add(n);
  n.show();
}

/** The Jira health of the last snapshot — the baseline for `shouldNotifyJiraAuth`. */
let prevJiraHealth: JiraHealth | undefined;

/**
 * One OS notification when Jira or twg starts rejecting the credentials: the
 * banner says it inside the app, but a tray-hidden app would otherwise lose
 * grouping without anyone noticing. Fires on the transition only, under the
 * same master switch and native toggle as the PR notifications.
 */
function handleJiraAuthNotification(health: JiraHealth | undefined): void {
  const notify = shouldNotifyJiraAuth(prevJiraHealth, health);
  prevJiraHealth = health;
  if (!notify || !health) return;
  let settings: Settings;
  try {
    settings = loadSettings();
  } catch {
    return;
  }
  if (!settings.notifications.enabled || !settings.notifications.native || !Notification.isSupported()) return;
  const body =
    health.source === "twg"
      ? "twg is not signed in to Atlassian. Open PR Dashboard to sign in again."
      : "Jira rejected your API token — it may have expired. Open PR Dashboard to replace it.";
  try {
    showOsNotification("PR Dashboard — Jira", body, false, focusMainWindow);
  } catch (e) {
    console.warn(`[notify] Jira auth toast failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * What the PR agent tells you about, as Settings › Agent › notifications ask:
 * a result waiting for you (a review to publish, a PR to merge), a failed run,
 * a finished one. A click brings the window up on the Board, where the
 * decision lives. Best-effort, like every notification.
 */
function handleAgentNotice({ kind, item }: AgentNotice): void {
  try {
    const s = loadSettings();
    if (!s.agent.notifications[kind] || !Notification.isSupported()) return;
    // The PR's head now: a result someone pushed past while it ran gets no toast, as the Board shows it as no move of yours.
    const head = poller?.getSnapshot()?.pullRequests.find((p) => p.id === item.prId)?.headOid ?? null;
    const title = agentNoticeTitle(kind, item, head);
    if (title === null) return;
    showOsNotification(title, `${item.title}\n${item.headline}`, !s.notifications.sound, () => {
      focusMainWindow();
      sendToRenderer("agent-show-board", item.runId);
    });
  } catch (e) {
    console.warn(`[agent] notification failed: ${(e as Error).message}`);
  }
}

/**
 * The compiled scripts Claude Code runs as Node — the guard hook and the
 * publish capture — from outside app.asar: electron-builder unpacks them
 * (`asarUnpack`), and a program started by another process can't read into
 * the archive.
 */
function unpackedScript(file: string): string {
  return path.join(__dirname, "agent", file).replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
}

/** The publish wrapper of a launched review session (`review-publish.ts`). */
const reviewPublisher: ReviewPublisher = (prs, events) =>
  prepareReviewPublisher({ execPath: process.execPath, script: unpackedScript("launch-publish.js"), settingsPath: settingsPath() }, prs, events);

/**
 * Diffs the new snapshot against the last, then delivers desktop notifications
 * per the user's settings: a native OS notification (click opens the PR) and/or
 * a sound. Best-effort — a failure here must never break the poll loop, and the
 * baseline is kept current even when settings can't be read, so re-enabling
 * notifications later doesn't replay a backlog.
 */
function handleNotifications(prs: PullRequest[]): void {
  const dbg = (msg: string): void => {
    if (process.env.PRD_DEBUG) console.log(`[notify] ${msg}`);
  };

  let settings: Settings;
  try {
    settings = loadSettings();
  } catch (e) {
    // Advance the baseline (avoids a replay storm once settings recover), but
    // surface this always-on, not only under PRD_DEBUG: a persistent settings
    // problem silently drops real transitions otherwise. The poller surfaces the
    // same failure to the UI as a config error; this keeps a diagnosable trace.
    prevNotifyPrs = prs;
    console.warn(`[notify] settings unreadable — notifications skipped this tick: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  const wasBaseline = prevNotifyPrs === null;

  // Advance the baseline and deliver via `runNotifyCycle`: it diffs, returns the
  // new baseline (always `prs`) BEFORE the injected delivery runs, and swallows
  // any delivery failure — so a throwing deliverer degrades to a skipped tick
  // and never replays a backlog. That ordering guarantee is unit-tested on the
  // pure helper; this callback holds only the Electron delivery.
  prevNotifyPrs = runNotifyCycle(prevNotifyPrs, prs, settings.notifications, (all) => {
    // A trigger the PR agent took in On mode: its own result is what you hear
    // about, not this toast as well (`agentTakesToast`, unit-tested).
    const agentState = agent?.getState();
    const agentItems = agentState?.enabled ? agentState.items : [];
    const events = all.filter((e) => !agentTakesToast(agentItems, e));
    if (events.length < all.length) dbg(`the agent stands in for ${all.length - events.length} toast(s)`);
    if (!settings.notifications.enabled) {
      dbg("disabled in Settings — nothing fires (enable it under Notifications)");
      return;
    }
    if (events.length === 0) {
      dbg(wasBaseline ? "baseline snapshot — no toasts on first tick" : "no notifiable transitions this tick");
      return;
    }

    // Decide delivery with the pure planner (summary-vs-individual split,
    // chime-once, native-off sound fallback all live there and are unit-tested);
    // this process only executes the descriptor.
    const kinds = events.map((e) => e.kind).join(", ");
    const plan = planDelivery(events, settings.notifications, {
      nativeSupported: Notification.isSupported(),
    });

    if (plan.mode === "none") {
      dbg(`no delivery channel: ${kinds}`);
      return;
    }

    const { native, sound } = settings.notifications;
    dbg(`delivering ${events.length} event(s) [native=${native} sound=${sound} mode=${plan.mode}]: ${kinds}`);

    if (plan.mode === "summary") {
      // Guarded like the individual branch: on the busiest path a throwing
      // Notification must leave a trace, not vanish into runNotifyCycle's catch.
      try {
        showOsNotification(
          "PR Dashboard",
          `${events.length} pull requests need your attention`,
          plan.summarySilent,
          focusMainWindow,
        );
      } catch (e) {
        console.warn(`[notify] summary toast failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (plan.mode === "individual") {
      events.forEach((ev, i) => {
        // Guard each toast independently so one failing construction/show can't
        // drop the remaining ones in the batch. Always-on (not PRD_DEBUG-gated)
        // so a delivery failure is diagnosable in production.
        try {
          showOsNotification(ev.title, ev.body, plan.silent[i], () => {
            // Validate before opening: the URL comes from a user-configured
            // GraphQL host, so guard the scheme like every other openExternal
            // call here. On a bad URL, fall back to surfacing the app.
            try {
              void shell.openExternal(validateExternalUrl(ev.url));
            } catch {
              focusMainWindow();
            }
          });
        } catch (e) {
          console.warn(`[notify] toast failed for ${ev.kind}: ${e instanceof Error ? e.message : String(e)}`);
        }
      });
    } else {
      // sound-only: no native window, but the user still wants an audible ping.
      sendToRenderer("notify-sound", undefined);
    }
  });
}

/** Registers/unregisters the OS "open at login" item. The installed app only —
 *  the item is written with this exe's path, so a dev or `win-unpacked` build
 *  would make the next sign-in start that build. Not supported on Linux. */
function applyLaunchAtLogin(enabled: boolean): void {
  if (!installedApp || process.platform === "linux") return;
  for (const stale of staleLoginItemsFor(process.platform)) app.setLoginItemSettings(stale);
  const options = loginItemSettingsFor(enabled, process.platform);
  app.setLoginItemSettings(options);
  if (process.env.PRD_DEBUG) {
    // Windows matches the entry by its full command line, so the query needs the
    // same args or it reports a registered item as absent.
    const { openAtLogin } = app.getLoginItemSettings({ args: options.args });
    console.log("[main] launchAtLogin", enabled, "-> openAtLogin", openAtLogin);
  }
}

/** Window chrome background for the current effective theme — matches the
 *  renderer's `--canvas` so there's no flash before paint nor a mismatched
 *  edge on resize. */
function themeBackground(): string {
  return nativeTheme.shouldUseDarkColors ? "#141417" : "#ebebee";
}

/** Drives the renderer's `prefers-color-scheme` (and native chrome) from the
 *  user's appearance preference. "system" hands control back to the OS. */
function applyThemeSource(theme: Settings["theme"]): void {
  nativeTheme.themeSource = theme;
}

/** Applies user preferences (launch-at-login + auto-update + close-to-tray +
 *  theme) to the OS/updater. */
function applyPreferences(settings: Settings, loaded = true): void {
  // Defaults standing in for settings that could not be read must not remove
  // the user's login item: that outlives the run.
  if (loaded) applyLaunchAtLogin(settings.launchAtLogin);
  setAutoUpdateEnabled(settings.autoUpdate);
  // Creates or removes the tray icon; a failure to create one leaves close
  // quitting (the controller says so) rather than hiding an unreachable window.
  trayController.setEnabled(settings.closeToTray);
  // The agent switched on or off, or its tray line, in the settings just saved.
  updateTrayAgent();
  applyThemeSource(settings.theme);
  claudeSessionsOn = settings.claude.enabled;
  void refreshClaudeSessions();
}

// --- Running Claude sessions --------------------------------------------------
// Which PR has a live Claude Code session. Read from Claude Code's own files on
// a short timer of its own — a session's status changes within seconds, far
// faster than the GraphQL tick — and only while the window is visible, like
// the snapshot pushes: hidden is the app's normal idle state. The renderer
// pulls the list again when it is shown.

const CLAUDE_SESSIONS_INTERVAL_MS = 5_000;
const claudeSessionScanner = createClaudeSessionScanner({
  groupsFile: () => path.join(app.getPath("userData"), "claude-group-sessions.json"),
});
let claudeSessionsOn = false;
let claudeSessions: ClaudeSessionInfo[] = [];
let claudeSessionsJson = "[]";

/** Where the app records the allow rule it added or still needs to remove. */
function addedRuleRecord(): string {
  return path.join(app.getPath("userData"), "claude-allow-rule.json");
}

function currentPublishAllowRule(): string | null {
  const wrapper = reviewPublishWrapperPath();
  return wrapper ? publishAllowRule(wrapper) : null;
}

/**
 * The publish wrapper's allow rule in the user's Claude Code settings: read,
 * added, or taken out. Removal takes the rule of every folder the wrapper may
 * live in, so one written for a folder it has since moved from goes too.
 */
function publishAllowRuleSync(change?: "add" | "remove"): PublishAllowRuleStatus {
  const rule = currentPublishAllowRule();
  const file = path.join(claudeConfigDir(), "settings.json");
  if (!change) return syncPublishAllowRule(file, rule);

  const record = addedRuleRecord();
  const recorded = readAddedRule(record);
  const remove = reviewPublishRoots().map((root) => publishAllowRule(path.join(root, "bin", "pr-review-publish.sh")));
  if (recorded) remove.push(recorded);
  const status = syncPublishAllowRule(file, rule, { add: change === "add", remove });
  diag(`claude allow rule ${change}: ${status.state}${status.error ? ` (${status.error})` : ""}`);
  if (change === "add" && status.state === "present") writeAddedRule(record, status.rule);
  if (change === "remove") {
    // Keep a record even for a manually added rule so the next Save retries cleanup.
    writeAddedRule(record, status.state === "absent" ? null : recorded ?? rule ?? remove[0]);
  }
  return status;
}

/** Scans again and pushes the list when it changed. Empty while the integration is off. */
async function refreshClaudeSessions(): Promise<ClaudeSessionInfo[]> {
  let next: ClaudeSessionInfo[] = [];
  // The agent needs the list too — to stay off a PR you're working on.
  if (claudeSessionsOn || agent?.isActive()) {
    try {
      // The agent's own runs are not "your" sessions: left in, the agent would
      // find itself on the PR and stand down.
      const own = agent?.ownSessionIds() ?? new Set<string>();
      next = (await claudeSessionScanner.scan()).filter((s) => !own.has(s.id));
    } catch (e) {
      if (process.env.PRD_DEBUG) console.error("[claude-sessions]", e);
      return claudeSessions;
    }
  }
  const json = JSON.stringify(next);
  if (json !== claudeSessionsJson) {
    claudeSessionsJson = json;
    claudeSessions = next;
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      sendToRenderer("claude-sessions", claudeSessions);
    }
    // The plan reads the sessions too; it would otherwise wait for the PRs to change.
    agent?.sessionsChanged();
  }
  return claudeSessions;
}


/**
 * Content-Security-Policy as a response header (not a <meta> tag, which would
 * forbid Vite's dev-mode inline preamble). Strict for the packaged file:// load;
 * relaxed for the Vite dev server (inline/eval + HMR websocket). Avatars come
 * from GitHub over https, so img-src allows https.
 */
function applyCsp(): void {
  const isDev = Boolean(process.env.ELECTRON_RENDERER_URL);
  const policy = isDev
    ? "default-src 'self' 'unsafe-inline' data: https: ws: http://localhost:*; script-src 'self' 'unsafe-inline' 'unsafe-eval'; img-src 'self' https: data:"
    : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'";
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [policy] },
    });
  });
}

function resolveAppIcon(): Electron.NativeImage | undefined {
  // Window icon (Windows/Linux taskbar + title bar). macOS uses the bundle icon.
  // Falls back to the default Electron icon if the file is missing.
  return loadAppIcon() ?? undefined;
}

/**
 * Windows AppUserModelID used for native toast attribution. Read from
 * `package.json`'s `build.appId` — the *same* key electron-builder reads to
 * stamp the installed app's shortcut — so the runtime value and the packaged
 * installer share one source and can't silently drift. `package.json` is bundled
 * into the app (see `build.files`), so this resolves in dev and packaged alike;
 * falls back to the known literal if it can't be read.
 */
function resolveWindowsAppId(): string {
  const fallback = "com.creatio.prdashboard"; // keep in sync with package.json build.appId
  try {
    const raw = fs.readFileSync(path.join(app.getAppPath(), "package.json"), "utf8");
    // Branch selection (present / malformed / missing / non-string) lives in the
    // pure `pickAppId`, which is unit-tested; this only does the file read.
    return pickAppId(raw, fallback);
  } catch {
    return fallback;
  }
}

function createWindow({ show = true }: { show?: boolean } = {}): void {
  // Size and position are restored from the last run. Without this the window
  // jumps back to the centered default on every launch — most visibly right
  // after an update, which is simply the restart the user notices.
  const savedWindowState = loadWindowState();
  mainWindow = new BrowserWindow({
    ...windowOptionsFrom(savedWindowState),
    ...titleBarOptions(process.platform, nativeTheme.shouldUseDarkColors),
    minWidth: 960,
    minHeight: 640,
    title: "PR Dashboard",
    backgroundColor: themeBackground(),
    autoHideMenuBar: true,
    icon: resolveAppIcon(),
    show,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // Let the renderer play the notification sound without a prior click —
      // pings fire on their own, never off a user gesture.
      autoplayPolicy: "no-user-gesture-required",
    },
  });

  // In tray mode the close button hides the window instead of destroying it,
  // and the tray menu (or relaunching the app, which the single-instance
  // handler routes to `focusMainWindow`) brings the dashboard back. Background
  // behavior while hidden is deliberately conditional: the idle gate keeps the
  // poller running only while a notification could actually be delivered
  // (`planPolling`'s hidden-window carve-out) — with notifications off
  // there is nothing a fetch could surface, so polling parks until the window
  // is shown again and the show-wake refresh catches it up. The three-way
  // close decision — hide / let a real quit through / no tray, so close as
  // usual — lives in `trayController.handleClose` and is unit-tested there.
  // `maximize()` also shows a hidden window, so a tray start defers the saved
  // maximized/full-screen state to the first time the window is shown.
  const restoreSavedState = (): void => {
    if (savedWindowState?.isFullScreen) mainWindow?.setFullScreen(true);
    else if (savedWindowState?.isMaximized) mainWindow?.maximize();
  };
  if (show) restoreSavedState();
  else mainWindow.once("show", restoreSavedState);

  // Geometry is written on a debounce while the window is dragged/resized, and
  // flushed on close — close-to-tray makes hidden-but-alive the normal idle
  // state, so a save-only-on-quit design would lose the last position whenever
  // the process is killed while hidden.
  const windowStateSaver = createWindowStateSaver(() => mainWindow);
  mainWindow.on("resize", () => windowStateSaver.schedule());
  mainWindow.on("move", () => windowStateSaver.schedule());
  mainWindow.on("maximize", () => windowStateSaver.schedule());
  mainWindow.on("unmaximize", () => windowStateSaver.schedule());
  mainWindow.on("enter-full-screen", () => windowStateSaver.schedule());
  mainWindow.on("leave-full-screen", () => windowStateSaver.schedule());

  mainWindow.on("close", (event) => {
    // Snapshot before the close decision: `handleClose` may hide the window,
    // and a hidden window's bounds are not reliable.
    windowStateSaver.flush();
    trayController.handleClose(event);
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  // A window now exists: release any second-instance focus that was deferred
  // because it arrived before the first window. Resolving again is a no-op.
  windowGate.markWindowReady();

  // Windows shutdown/restart/logout never emits `before-quit` (documented
  // Electron behavior), so the quit latch must come from the window's own
  // session-end signal — otherwise close-to-tray would intercept the OS's
  // close and hold up the logout. The agent hears of it here for the same
  // reason: its runs are written down as interrupted (and go on at the next
  // start) before Windows ends their processes, rather than read as finished.
  mainWindow.on("session-end", () => {
    trayController.markQuitting();
    agent?.stop();
  });

  // Returning to the dashboard (focus / un-minimize / re-show) should refresh
  // immediately rather than wait out the parked idle cadence. A visible window
  // also re-arms the quit latch: if the user can see the dashboard, whatever
  // exit was in flight was cancelled — at any stage of the quit pipeline.
  const wakePoller = (): void => void poller?.wake();
  const backFromHiding = (): void => {
    trayController.cancelQuitting();
    // An update's quit or a Restart that didn't happen: a later plain Quit ends the runs again.
    quitRuns.shown();
    wakePoller();
  };
  mainWindow.on("focus", backFromHiding);
  mainWindow.on("show", backFromHiding);
  mainWindow.on("restore", wakePoller);

  // No system frame on Windows means no menu bar on Alt: open the same menu.
  if (process.platform === "win32") {
    const altTap = createAltTap();
    mainWindow.on("blur", () => altTap.reset());
    mainWindow.webContents.on("before-input-event", (_event, input) => {
      if (altTap.onInput(input) && mainWindow) Menu.getApplicationMenu()?.popup({ window: mainWindow, x: 8, y: 8 });
    });
  }

  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    console.error("[main] render process gone:", details.reason);
  });
  mainWindow.webContents.on("did-fail-load", (_event, code, desc) => {
    console.error(`[main] renderer failed to load: ${code} ${desc}`);
  });

  // External links (PR titles, check badges) must open in the system browser,
  // never as an in-app Electron window. A target=_blank / window.open is routed
  // here; navigations away from the app shell are likewise sent to the browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    if (devUrl && url.startsWith(devUrl)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });

  // Optional non-interactive boot gate: when PRD_SMOKE_EXIT_MS is set, quit a
  // moment after the renderer finishes loading. Lets `electron .` double as a
  // "does it boot?" check in CI/dev without a human watching the window.
  const smokeExitMs = Number(process.env.PRD_SMOKE_EXIT_MS);
  if (Number.isFinite(smokeExitMs) && smokeExitMs > 0) {
    mainWindow.webContents.once("did-finish-load", () => {
      if (process.env.PRD_DEBUG) console.log("[smoke] renderer finished loading");
      setTimeout(() => app.quit(), smokeExitMs);
    });
    // Backstop so a hung load can never wedge a non-interactive run.
    setTimeout(() => app.quit(), smokeExitMs + 10_000);
  }

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../../renderer/index.html"));
  }
}

/**
 * The snapshot without Upsource reviews: what every GitHub action (the agent,
 * Claude launches, closing a stale PR) looks PRs up in.
 */
function githubSnapshot(): DashboardResponse | null {
  const snapshot = poller?.getSnapshot() ?? null;
  return snapshot ? githubOnly(snapshot) : null;
}

/** Current cached dashboard state as an IPC result. */
function dashboardResult(): DashboardResult {
  const configError = poller?.getConfigError() ?? null;
  if (configError) {
    return { ok: false, kind: "config", error: configError };
  }
  const snapshot = poller?.getSnapshot() ?? null;
  if (!snapshot) {
    return { ok: false, kind: "transient", error: "No data available yet." };
  }
  return { ok: true, snapshot };
}

function registerIpc(): void {
  // Initial paint: cached snapshot (waits for the first tick so it isn't empty).
  ipcMain.handle("dashboard:get", async (): Promise<DashboardResult> => {
    await poller?.awaitFirstTick();
    return dashboardResult();
  });

  // Manual "Refresh": force an immediate poll, then return the fresh state.
  ipcMain.handle("dashboard:refresh", async (): Promise<DashboardResult> => {
    await poller?.refresh();
    // Piggy-back an update check on the manual Refresh so the user isn't stuck
    // waiting for the periodic timer. Fire-and-forget; no-op in dev / when off.
    checkForUpdatesNow();
    return dashboardResult();
  });

  ipcMain.handle("config:get", async (): Promise<ConfigResult> => {
    try {
      return { ok: true, config: toPublicConfig(loadSettings(), hasCommand("codex")) };
    } catch (e) {
      if (e instanceof ConfigError) return { ok: false, error: e.message };
      throw e;
    }
  });

  ipcMain.handle("seen:mark", async (_event, items: unknown) => {
    // The setting has to reach markSeen: while tracking is off the renderer's
    // comment count is deliberately stale, and writing it would rebaseline
    // downward — see markSeen. Read defensively: `loadSettings` throws on an
    // invalid settings.json, a state the app deliberately survives (config-error
    // banner, last snapshot still on screen and clickable), and the renderer
    // swallows this call's rejection — so letting it throw here would silently
    // stop mark-as-seen from working at all, which the handler never did before.
    let trackComments = true;
    try {
      trackComments = loadSettings().trackComments;
    } catch (e) {
      if (process.env.PRD_DEBUG) console.log("[seen] settings unreadable, assuming tracking on:", e);
    }
    await markSeen(validateSeenItems(items), seenStatePath(), { trackComments });
  });

  ipcMain.handle("ignored:set", async (_event, id: unknown, ignored: unknown) => {
    const args = validateIgnoredArgs(id, ignored);
    await setIgnored(args.id, args.ignored, ignoredStatePath());
    dockBadge.setIgnored(args.id, args.ignored);
    // No forced poll: the renderer updates its own copy optimistically, and the
    // next natural tick re-applies the persisted set — so this doesn't spend the
    // rate-limit budget on every ignore click.
  });

  ipcMain.handle("app:openExternal", async (_event, url: unknown) => {
    await shell.openExternal(validateExternalUrl(url));
  });

  // The renderer sends only the PR id, a fixed kind and the in-terminal flag:
  // the PR's state, its repository and the prompt are all read here, so
  // nothing from the renderer reaches the shell.
  ipcMain.handle(
    "claude:launch",
    async (_event, raw: unknown, rawKind?: unknown, rawInTerminal?: unknown, rawClone?: unknown): Promise<ClaudeLaunchResult> => {
      const id = validatePrId(raw);
      const kind = validateClaudeKind(rawKind);
      const inTerminal = validateInTerminal(rawInTerminal);
      const pr = githubSnapshot()?.pullRequests.find((p) => p.id === id);
      // A yes only: where the clone goes and from where is main's (`cloneTarget`).
      const clone = validateCloneConsent(rawClone);
      if (!pr) return { ok: false, error: "This PR is no longer on the dashboard." };
      let settings: Settings;
      try {
        settings = loadSettings();
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
      const result = await launchClaude(pr, settings.claude, {
        trackComments: settings.trackComments,
        openUrl: (url) => shell.openExternal(url),
        kind,
        inTerminal,
        clone,
        publisher: reviewPublisher,
      });
      // The new session registers within seconds; look again soon after rather
      // than leave the card without it for a full interval.
      if (result.ok) setTimeout(() => void refreshClaudeSessions(), 2_000);
      return result;
    },
  );

  // Like claude:launch: only the kind, the group's Jira key and the PR ids
  // cross over, and the PRs (their links, repositories, roles) come from
  // main's snapshot.
  ipcMain.handle(
    "claude:launchGroup",
    async (_event, rawKind: unknown, rawKey: unknown, rawIds: unknown): Promise<ClaudeGroupLaunchResult> => {
      const { kind, key, ids } = validateGroupLaunchArgs(rawKind, rawKey, rawIds);
      // A group can hold Upsource reviews; Claude works on GitHub PRs only.
      const byId = new Map(githubSnapshot()?.pullRequests.map((p) => [p.id, p]));
      // In the order the renderer listed them, which is the order it shows.
      const prs = ids.flatMap((id) => byId.get(id) ?? []);
      let settings: Settings;
      try {
        settings = loadSettings();
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
      const agentState = agent?.getState();
      const result = await launchGroup(kind, key, prs, settings.claude, {
        openUrl: (url) => shell.openExternal(url),
        publisher: reviewPublisher,
        agentReviewed: (pr) => agentState?.enabled === true && agentGaveVerdict(agentState.items, pr),
      });
      if (result.ok && kind !== "codexReview") setTimeout(() => void refreshClaudeSessions(), 2_000);
      return result;
    },
  );

  // The allow rule Settings shows for Claude Desktop launches: main alone knows the wrapper's path.
  ipcMain.handle("claude:publishAllowRule", (): PublishAllowRuleStatus => publishAllowRuleSync());
  ipcMain.handle("claude:addPublishAllowRule", (): PublishAllowRuleStatus => {
    if (!canInstallPublishAllowRule(loadSettings().claude)) {
      throw new Error("Save Settings with Claude launches and a publication switch enabled before adding this rule.");
    }
    return publishAllowRuleSync("add");
  });

  ipcMain.handle("claude:sessions", async (): Promise<ClaudeSessionInfo[]> => refreshClaudeSessions());

  // The PR agent. The renderer names a run or a PR by id and an action from a
  // fixed list; what a run does, where and with which tools stays in main.
  ipcMain.handle("agent:get", (): AgentState | null => agent?.getState() ?? null);
  ipcMain.handle("agent:action", async (_e, raw: unknown): Promise<AgentActionResult> => {
    if (!agent) return { ok: false, error: "The agent is off in fixture mode." };
    let action: AgentAction;
    try {
      action = validateAgentAction(raw);
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    return agent.act(action);
  });
  // The agent's log in the file manager: one JSON line per thing it did and per
  // card that moved on the Board — what to read back when something went wrong.
  // Nothing crosses over: the path is main's own.
  ipcMain.handle("agent:revealLog", async (): Promise<void> => {
    const dir = path.join(app.getPath("userData"), "agent");
    const log = path.join(dir, "log.jsonl");
    if (fs.existsSync(log)) {
      shell.showItemInFolder(log);
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
  });
  ipcMain.handle("agent:diagramsChecked", (_e, rawId: unknown, rawResults: unknown): void => {
    const { requestId, results } = validateDiagramsChecked(rawId, rawResults);
    diagramChecks.get(requestId)?.(results);
  });

  // Only the session id crosses over. Main resolves the Desktop link or
  // terminal target from its own scan of the registry.
  ipcMain.handle("claude:focusSession", async (_event, raw: unknown): Promise<FocusClaudeSessionResult> => {
    const id = validateClaudeSessionId(raw);
    if (!claudeSessionsOn) return { ok: false, error: "Claude integration is off — turn it on in Settings." };
    return claudeSessionScanner.focus(id, {
      openUrl: (url) => shell.openExternal(url),
      terminal: () => loadSettings().claude.terminal,
    });
  });

  ipcMain.handle("settings:get", async (): Promise<Settings> => loadSettings());

  ipcMain.handle("settings:save", async (_event, raw: unknown): Promise<SaveSettingsResult> => {
    try {
      let previousJira: Settings["jira"];
      let previousClaude: Settings["claude"] | undefined;
      try {
        const previous = loadSettings();
        previousJira = previous.jira;
        previousClaude = previous.claude;
      } catch {
        previousJira = undefined;
      }
      const saved = persistSettings(raw);
      // Install once while Claude launches and publication are on. Keep a failed
      // removal pending even after the Dashboard settings have been saved.
      let ruleWarning: string | undefined;
      const ruleAction = ruleActionOnSave(
        previousClaude && canInstallPublishAllowRule(previousClaude),
        canInstallPublishAllowRule(saved.claude),
        currentPublishAllowRule(),
        readAddedRule(addedRuleRecord()),
      );
      if (ruleAction) {
        const rule = publishAllowRuleSync(ruleAction);
        if (rule.state === "invalid") ruleWarning = rule.error;
      }
      // The site URL / account identify what the Jira caches describe: the
      // parent cache is keyed by issue key alone, so entries resolved against
      // the old site would otherwise be served for the new one for up to its
      // TTL. A connection change invalidates them exactly like a token change.
      if (
        saved.jira?.baseUrl !== previousJira?.baseUrl ||
        saved.jira?.email !== previousJira?.email
      ) {
        clearJiraCaches();
      }
      applyPreferences(saved);
      // Apply immediately: a fresh poll re-resolves tokens and re-fetches, and
      // its snapshot/config-error is pushed to the renderer. Not awaited: the
      // poll hits every host and then Jira (twg can take seconds, and a changed
      // site starts with empty caches), and Settings only closes on this reply.
      void poller?.refresh();
      // The agent plans on snapshots, and the poller sends one only when the
      // PRs changed — switching the agent on must not wait for a PR to move.
      // It plans on the snapshot it has; the fresh poll's lands as usual.
      agent?.refresh();
      // The tray preference can fail to take effect (no usable icon, or
      // the platform refused a tray). Saying
      // "saved" while close actually quits would strand the user believing
      // the app watches in the background — surface it.
      if (saved.closeToTray && !trayController.hidesToTray()) {
        return {
          ok: true,
          warning:
            "Close to tray couldn't be enabled — no tray icon could be created on this system, so the close button will quit the app." +
            (ruleWarning ? ` ${ruleWarning}` : ""),
        };
      }
      return ruleWarning ? { ok: true, warning: ruleWarning } : { ok: true };
    } catch (e) {
      if (e instanceof ConfigError) return { ok: false, error: e.message };
      return { ok: false, error: (e as Error).message };
    }
  });

  // Appearance toggle: apply instantly (so the click is reflected without a
  // Save), then persist into settings. A broken settings file shouldn't block
  // the live toggle, so persistence is best-effort.
  ipcMain.handle("view-mode:report", (_event, raw: unknown): void => markViewMode(validateViewMode(raw)));

  ipcMain.handle("theme:set", async (_event, raw: unknown): Promise<void> => {
    const theme = validateThemePreference(raw);
    applyThemeSource(theme);
    try {
      persistSettings({ ...loadSettings(), theme });
    } catch {
      /* keep the in-session theme even if the file can't be written */
    }
  });

  // The look (Flat / Neumorphism / Claymorphism): the renderer applies it
  // itself; main only keeps it.
  ipcMain.handle("style:set", async (_event, raw: unknown): Promise<void> => {
    const uiStyle = validateUiStyle(raw);
    try {
      persistSettings({ ...loadSettings(), uiStyle });
    } catch {
      /* the look still switches for this session */
    }
  });

  ipcMain.handle("gh:status", async (): Promise<GhStatus> => {
    try {
      return getGhStatus(loadSettings());
    } catch {
      // An invalid settings file shouldn't break the gh probe.
      return { installed: getGhStatus(defaultSettings()).installed, hosts: [] };
    }
  });

  // `cached` answers at once: the last twg status, or `checking` while the first
  // `twg whoami` runs. `fresh` waits for a new one; concurrent reads share it.
  const twgStatus = createTwgStatusCache(getTwgStatus);
  ipcMain.handle("jira:status", async (_event, raw: unknown): Promise<JiraStatus> => {
    const mode = validateJiraStatusMode(raw);
    let twg = mode === "fresh" ? await twgStatus.refresh() : twgStatus.current();
    if (!twg) {
      void twgStatus.refresh();
      twg = { state: "checking" };
    }
    return getJiraStatus(loadSettings, twg);
  });

  ipcMain.handle("jira:twgLogin", async () => {
    try {
      await openTwgLogin();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  ipcMain.handle("jira:setToken", async (_event, raw: unknown) => {
    const result = setJiraToken(validateJiraToken(raw));
    // A token change can flip grouping availability — re-poll so parents resolve
    // (or clear) without waiting for the next natural tick.
    if (result.ok) await poller?.refresh();
    return result;
  });

  ipcMain.handle("upsource:status", async () => getUpsourceStatus(loadSettings));

  ipcMain.handle("upsource:setToken", async (_event, raw: unknown) => {
    const result = setUpsourceToken(validateUpsourceToken(raw));
    // Read the reviews with the new token now, in the background: Settings
    // closes only on this reply. The source reads with the token on disk now,
    // even when a poll that started before the save is still running, and the
    // snapshot is built again at once so a removed token shows straight away.
    if (result.ok) {
      upsourceSource?.kick(true);
      poller?.rebuildSnapshot();
    }
    return result;
  });

  ipcMain.handle("app:getVersion", async (): Promise<string> => app.getVersion());

  ipcMain.handle("app:getWhatsNew", async () => {
    const current = app.getVersion();
    const stored = loadWhatsNewRecord();
    const { record, highlightUntil } = whatsNewFor(stored, current, Date.now());
    if (JSON.stringify(record) !== JSON.stringify(stored)) saveWhatsNewRecord(record);
    if (highlightUntil === null) return null;
    return {
      version: current,
      url: `https://github.com/Alexandr-Kravchuk/github-pr-manager/releases/tag/v${current}`,
      highlightUntil,
    };
  });

  ipcMain.handle("app:dismissWhatsNew", async () => {
    acknowledgeVersion(app.getVersion());
  });

  ipcMain.handle("app:getStyleOffer", async (): Promise<boolean> => styleOffer);

  // Closed once, never offered again — not on this run, not on the next.
  ipcMain.handle("app:dismissStyleOffer", async (): Promise<void> => {
    styleOffer = false;
    saveStyleOfferRecord({ done: true });
  });

  ipcMain.handle("app:dataCopy", async (): Promise<DataCopy | null> => dataCopy);

  // No argument: only the folder main found is ever shown.
  ipcMain.handle("app:showDataCopy", async (): Promise<void> => {
    if (dataCopy) await shell.openPath(dataCopy.dir);
  });

  ipcMain.handle("app:copyText", async (_event, text: unknown): Promise<void> => {
    clipboard.writeText(validateClipboardText(text));
  });

  // Stale-PR close. As with the Claude launcher, only the PR id (and the
  // dialog's choices) cross over: the host, the PR node id and the Jira key are
  // read from the snapshot here, and `stale-close.ts` re-checks it is yours.
  const staleDeps: StaleCloseDeps = {
    loadSettings,
    resolveGhToken,
    getJiraToken,
    closePullRequest,
    fetchTaskInfo,
    transitionTask,
    deleteTask,
  };
  const snapshotPr = (id: string) => githubSnapshot()?.pullRequests.find((p) => p.id === id);

  ipcMain.handle("pr:reviewReadiness", async (_event, raw: unknown): Promise<ReviewReadiness> => {
    const pr = snapshotPr(validatePrId(raw));
    if (!pr) return inaccessibleReadiness(null, "This PR is no longer on the dashboard.");
    if (isMockMode()) return inaccessibleReadiness(pr.headOid, "GitHub is unavailable in fixture mode.");
    try {
      const hostname = new URL(pr.url).hostname;
      const host = loadSettings().hosts.find((entry) => entry.label === pr.hostLabel && ghHostnameFromUrl(entry.graphqlUrl) === hostname);
      if (!host) return inaccessibleReadiness(pr.headOid, "There is no configured GitHub host for this PR.");
      return await fetchReviewReadiness({ graphqlUrl: host.graphqlUrl, token: resolveGhToken(host.graphqlUrl) }, pr);
    } catch {
      return inaccessibleReadiness(pr.headOid, "Could not read readiness from the configured GitHub host.");
    }
  });

  ipcMain.handle(
    "stale:jiraTask",
    async (_event, raw: unknown): Promise<{ ok: true; task: JiraTaskInfo } | { ok: false; error: string }> => {
      if (isMockMode()) return { ok: false, error: "Jira is not reachable in fixture mode." };
      return staleJiraTask(snapshotPr(validatePrId(raw)), staleDeps);
    },
  );

  ipcMain.handle("stale:close", async (_event, raw: unknown, rawOptions: unknown): Promise<CloseStaleResult> => {
    const id = validatePrId(raw);
    const options = validateCloseStaleOptions(rawOptions);
    if (isMockMode()) {
      return { ok: false, prClosed: false, jira: null, error: "Closing PRs is disabled in fixture mode." };
    }
    const result = await closeStale(snapshotPr(id), options, staleDeps);
    // Take the card off now: the search index lags the close, so a poll alone
    // would keep returning the PR for a while (see `forgetClosed`).
    if (result.prClosed) poller?.forgetClosed(id);
    return result;
  });

  // No argument: the city comes from the saved settings and the coordinates
  // from the location saved by "Use my location", so the renderer cannot
  // point the request anywhere else. A typed city wins over the location.
  const weather = createWeatherService();
  const locationFile = path.join(app.getPath("userData"), "weather-location.json");
  const currentWeather = async (): Promise<WeatherStatus> => {
    let city = "";
    try {
      city = loadSettings().weatherCity ?? "";
    } catch {
      /* unreadable settings: fall back to the location, else no weather */
    }
    if (city.trim()) return weather.get(city);
    const loc = readSavedLocation(locationFile);
    return loc ? weather.get(loc) : { state: "off" };
  };
  ipcMain.handle("weather:get", () => currentWeather());
  // The location comes from the OS through main (main/locate.ts), never from
  // the renderer, and only on the user's click in Settings. One at a time.
  const locateHelper = app.isPackaged
    ? path.join(process.resourcesPath, "prd-locate.app")
    : path.join(app.getAppPath(), "dist", "native", "prd-locate.app");
  let locating: Promise<WeatherLocateResult> | null = null;
  ipcMain.handle("weather:locate", (): Promise<WeatherLocateResult> => {
    locating ??= (async (): Promise<WeatherLocateResult> => {
      const r = await locate({ helperApp: locateHelper });
      if (process.env.PRD_DEBUG) console.log(`[weather] locate: ${r.status}`);
      if (r.status === "ok") saveLocation(locationFile, r);
      const message = r.status === "failed" || r.status === "unavailable" ? r.reason : undefined;
      return { outcome: r.status === "ok" ? "granted" : r.status, ...(message ? { message } : {}), weather: await currentWeather() };
    })().finally(() => {
      locating = null;
    });
    return locating;
  });
  ipcMain.handle("weather:forgetLocation", (): Promise<WeatherStatus> => {
    forgetLocation(locationFile);
    return currentWeather();
  });
}

// The primary instance's startup, run once the app is ready. Extracted from the
// whenReady callback (a) to keep the lock-acquisition branch below shallow and
// readable, and (b) so the single-instance decision logic lives in the
// unit-tested single-instance.ts rather than an inline closure.
function startApp(): void {
  // A source launch uses Electron.app, whose bundle has Electron's Dock icon.
  if (process.platform === "darwin" && !app.isPackaged) {
    const icon = loadAppIcon();
    if (icon) app.dock?.setIcon(icon);
  }

  diag(
    `start v${app.getVersion()} pid=${process.pid} installed=${installedApp} ` +
      `userData=${app.getPath("userData")} argv=${JSON.stringify(process.argv.slice(1))}`,
  );
  // Before anything reads settings: a copy here explains settings that look reset.
  const copies = findDataCopies({
    platform: process.platform,
    appData: app.getPath("appData"),
    userData: app.getPath("userData"),
    localAppData: process.env.LOCALAPPDATA,
  });
  for (const c of copies) {
    diag(`data copy (${c.where}) of ${c.appName}: ${c.dir}, settings changed ${new Date(c.changedAt).toISOString()}`);
  }
  dataCopy = copies[0] ?? null;
  // Must run before any `gh` invocation: a Finder/.app launch inherits a minimal
  // PATH without Homebrew, so without this `gh` is not found and token
  // resolution fails with a misleading "not signed in".
  ensureCliPath();

  // Windows attributes toast notifications to an AppUserModelID; without this
  // they can show under a generic name (or not at all). Must match the
  // electron-builder `appId` so the packaged install's shortcut lines up.
  if (process.platform === "win32") app.setAppUserModelId(resolveWindowsAppId());

  if (process.env.PRD_DEBUG) {
    console.log("[main] userData:", app.getPath("userData"));
    console.log("[main] PATH:", process.env.PATH);
  }

  applyCsp();
  registerIpc();

  // Before "What's new" is seeded: its record is what tells an update from a
  // fresh install, which never gets the style offer.
  const offerAtStart = styleOfferAtStart(loadStyleOfferRecord(), loadWhatsNewRecord() !== null);
  styleOffer = offerAtStart.offer;
  if (offerAtStart.write) {
    try {
      saveStyleOfferRecord(offerAtStart.write);
    } catch (e) {
      console.warn("[main] could not save the style offer record:", (e as Error).message);
    }
  }

  // Seed the acknowledged version on first run so "What's new" doesn't flash
  // on a fresh install.
  if (loadWhatsNewRecord() === null) {
    acknowledgeVersion(app.getVersion());
  }

  // Reads in the background; each finished read builds the snapshot again.
  upsourceSource = isMockMode()
    ? null
    : createUpsourceSource({ loadSettings, getToken: getUpsourceToken, onUpdate: () => poller?.rebuildSnapshot() });

  poller = new Poller({
    log: pollDiag,
    loadSettings,
    toHostConfigs,
    statePath: seenStatePath(),
    ignoredStatePath: ignoredStatePath(),
    teamRequestsPath: path.join(app.getPath("userData"), "team-requests.json"),
    appVersion: app.getVersion(),
    // No real Jira calls in fixture mode; the mock overrides below win anyway.
    enrichJira: isMockMode() ? undefined : buildJiraEnricher(loadSettings),
    upsource: upsourceSource ?? undefined,
    taskPrs: isMockMode() ? undefined : createTaskPrSource({ onUpdate: () => poller?.rebuildSnapshot() }),
    onSnapshot: (snapshot) => {
      if (process.env.PRD_DEBUG) {
        console.log(
          `[snapshot] prs=${snapshot.pullRequests.length} errors=${snapshot.errors.length} rate=${JSON.stringify(snapshot.rateLimits)}`,
        );
      }
      // A tray-hidden window can stay hidden for days; pushing snapshots at
      // it pays a full-payload IPC clone plus an offscreen re-render for
      // nothing. The renderer reloads on show (its visibilitychange/focus wake
      // calls getDashboard) and the show handler wakes the poller, so a gated
      // push loses nothing.
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
        sendToRenderer("snapshot", snapshot);
      }
      // The agent first: a regular toast for a trigger it just took in On is
      // left out (its own result is what you hear about), and it can only tell
      // once it has taken it.
      agent?.onSnapshot(githubOnly(snapshot));
      handleNotifications(snapshot.pullRequests);
      dockBadge.update();
      handleJiraAuthNotification(snapshot.jiraHealth);
    },
    onConfigError: (message) => {
      if (process.env.PRD_DEBUG) console.error("[config-error]", message);
      sendToRenderer("config-error", message);
    },
    planPoll: planDashboardPoll,
    // PRD_MOCK: canned PRs instead of gh/network — see mock.ts.
    ...(isMockMode() ? mockPollerOverrides(app.getPath("userData")) : {}),
  });
  poller.start();

  if (!isMockMode()) {
    agent = createAgent({
      dir: path.join(app.getPath("userData"), "agent"),
      loadSettings,
      getSnapshot: githubSnapshot,
      getSessions: () => claudeSessions,
      findCheckout,
      // Run by Claude Code before each tool call, as Node (ELECTRON_RUN_AS_NODE).
      hookScript: unpackedScript("hook.js"),
      // Behind each review's publish wrapper: records what the review would post.
      captureScript: unpackedScript("capture.js"),
      execPath: process.execPath,
      openResume: (dir, sessionId) => resumeClaudeSession(dir, sessionId, loadSettings().claude.terminal, (url) => shell.openExternal(url)),
      fetchPr: async (pr) => {
        const host = toHostConfigs(loadSettings()).find((h) => h.label === pr.hostLabel);
        return host ? fetchPullRequest(host, pr.id, pr.roles) : null;
      },
      notify: handleAgentNotice,
      onChange: scheduleAgentPush,
      checkMermaid,
    });
    updateTrayAgent();
  }

  // Pause polling across sleep; refresh on resume / unlock so the first thing
  // the user sees on return is current rather than stale.
  powerMonitor.on("suspend", () => {
    systemSuspended = true;
    // A run's time limit skips the sleep (`awakeDeadline`); the line says when it happened.
    diag(`system suspend (agent runs working: ${agent?.getState().running.length ?? 0})`);
  });
  // Unplugged: the computer may sleep again; plugged in, a working run keeps it awake.
  powerMonitor.on("on-battery", () => updateKeepAwake());
  powerMonitor.on("on-ac", () => updateKeepAwake());
  powerMonitor.on("resume", () => {
    diag("system resume");
    systemSuspended = false;
    void poller?.wake();
  });
  powerMonitor.on("unlock-screen", () => void poller?.wake());

  // Resolve the saved appearance before the first window so the initial paint
  // and the native window background already match (no dark flash in light mode).
  // Fall back to defaults if the settings file is invalid.
  let prefs: Settings;
  let prefsLoaded = false;
  try {
    prefs = loadSettings();
    prefsLoaded = true;
    diag(`settings: ${prefs.hosts.length} host(s), agent ${prefs.agent.enabled ? "on" : "off"}`);
  } catch (e) {
    diag(`settings: not loaded at start — ${(e as Error).message}`);
    prefs = defaultSettings();
  }
  applyThemeSource(prefs.theme);

  // Keep the window's native background in sync when the effective theme flips —
  // an OS change under "system", or a Light/Dark toggle.
  nativeTheme.on("updated", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(themeBackground());
      if (process.platform === "win32") mainWindow.setTitleBarOverlay(windowsOverlay(nativeTheme.shouldUseDarkColors));
    }
  });

  // Started by the OS login item with close-to-tray on: come up in the tray
  // rather than putting a window in front of the user on every sign-in — on
  // macOS only, where the menu bar icon stays in sight (`startsInTray`).
  const launchedAtLogin = wasLaunchedAtLogin(
    process.argv,
    process.platform === "darwin" ? app.getLoginItemSettings().wasOpenedAtLogin : undefined,
  );
  const startInTray = startsInTray(process.platform, launchedAtLogin, prefs.closeToTray);
  createWindow({ show: !startInTray });

  // The application menu owns the keyboard shortcuts (Settings on CmdOrCtrl+,
  // Refresh on CmdOrCtrl+R). Both actions belong to the renderer — it owns the
  // view and the loading state — so the menu surfaces the window and forwards
  // them over IPC; the pair lives in `createMenuActions` so that behaviour is
  // unit-tested rather than only wired. Installed after the window so the
  // forwarded events have somewhere to land.
  installAppMenu(
    {
      ...createMenuActions({
        focusWindow: focusMainWindow,
        send: (channel, payload) => sendToRenderer(channel, payload),
      }),
      restart: () => quitRuns.restart(),
    },
    { devItems: !app.isPackaged },
  );

  // A `win-unpacked` build ships app-update.yml too, and its update would run
  // the real installer over the installed app.
  if (installedApp) initAutoUpdater((status) => sendToRenderer("update-status", status));

  // Apply the remaining prefs (launch-at-login + auto-update; theme re-applied
  // harmlessly). Runs after the updater is initialized.
  applyPreferences(prefs, prefsLoaded);

  // The tray icon only exists once applyPreferences has run. If it failed to
  // appear, a hidden window would be unreachable, so show it after all.
  if (startInTray && !trayController.hidesToTray()) focusMainWindow();

  setInterval(() => {
    const visible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    // While the agent is on it scans hidden too: it must see a session you open on its PR.
    if ((claudeSessionsOn && visible) || agent?.isActive()) {
      void refreshClaudeSessions();
    }
  }, CLAUDE_SESSIONS_INTERVAL_MS);

  app.on("activate", () => {
    // A window may exist but be hidden in the tray — reactivating (dock click,
    // relaunch) has to bring that one back, not leave the user staring at
    // nothing because `getAllWindows()` was non-empty.
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else {
      focusMainWindow();
    }
  });
}

// Enforce single instance: if another copy already holds the OS lock, quit this
// one; otherwise register the second-instance refocus and proceed with startup.
// Without this guard the OS login-item and any accidental double-launch each
// spin up their own window. The decision logic is unit-tested in
// single-instance.ts, and this wiring is covered by a fake-electron test that
// requires the COMPILED dist/main/main/main.js (see the "main.js wiring" tests in
// tests/run-tests.cjs). The deps stay injectable callbacks because importing this
// module runs the real lock request at import time — so tests drive the compiled
// output with electron mocked rather than importing the TS source directly.
const isPrimaryInstance = acquireSingleInstanceLock({
  requestSingleInstanceLock: () => app.requestSingleInstanceLock(),
  quit: () => app.quit(),
  onSecondInstance: (handler) => {
    app.on("second-instance", handler);
  },
  getMainWindow: () => mainWindow,
  focusMainWindow,
  whenWindowReady: windowGate.whenWindowReady,
});

// All startup and window lifecycle stays inside the primary-instance branch: a
// non-primary instance has already been told to quit and must never register
// `ready` or `window-all-closed` handlers. Gating on the boolean makes that
// exclusion structural, independent of Electron's internal ready/quit timing.
if (isPrimaryInstance) {
  void app.whenReady().then(startApp);

  // Closing the last window quits — unless close-to-tray is on, in which case
  // the window is hidden rather than closed and this never fires (see the
  // `close` handler in createWindow).
  app.on("window-all-closed", () => {
    poller?.stop();
    app.quit();
  });

  // A normal exit (tray menu Quit, Cmd+Q, app.quit()) passes through here,
  // which releases the close handler's hold on the window. Two real exits do
  // NOT: the updater's quitAndInstall on macOS closes windows BEFORE emitting
  // before-quit (latched below via before-quit-for-update), and Windows
  // shutdown/logout never emits before-quit at all (latched via the window's
  // session-end in createWindow). If a quit is cancelled at any stage, the
  // latch is re-armed when the window is next shown — a state-based reset
  // instead of second-guessing the quit pipeline's event timing.
  app.on("before-quit", () => {
    trayController.markQuitting();
    // A Quit ends the agent's runs; an update or a Restart leaves them running
    // under their supervisors, and the next start takes them up (`reattach`).
    quitRuns.beforeQuit();
  });

  // electron-updater's quitAndInstall: emitted on Electron's native
  // autoUpdater by Squirrel.Mac (which closes all windows first and only
  // emits before-quit after they are gone — the close would be intercepted
  // and the update would never install) and, for symmetry, by
  // electron-updater's Windows path right before its app.quit().
  // On both it comes before before-quit, so the agent's runs outlive the update.
  nativeAutoUpdater.on("before-quit-for-update", () => {
    trayController.markQuitting();
    quitRuns.beforeQuitForUpdate();
  });
}
