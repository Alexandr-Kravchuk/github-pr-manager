import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";

import { AgentCompanion } from "./components/AgentCompanion";
import { AgentContext } from "./components/agent-context";
import logoUrl from "./assets/logo.png";
import { PrBoard } from "./components/PrBoard";
import { GroupClaudeButton } from "./components/ClaudeButton";
import { TaskBlocks } from "./components/TaskBlocks";
import { JiraKeyPill } from "./components/card-controls";
import { PrCard } from "./components/PrCard";
import { PrTable } from "./components/PrTable";
import { PrTile } from "./components/PrTile";
import { SettingsScreen } from "./components/Settings";
import { ActionToast, type ToastContent } from "./components/ActionToast";
import { handleListKey, selectFirstPr, selectPrIfLost } from "./pr-nav";
import { WinterTree } from "./components/WinterTree";
import { ViewSwitch } from "./components/ViewSwitch";
import { Select } from "./components/Select";
import { cn, relativeTime } from "./format";
import { parseDiagrams } from "./mermaid";
import { playNotifySound } from "./notify-sound";
import { shouldAllowForcedRefresh, shouldRefreshOnKey } from "../../shared/hotkeys";
import {
  activeFilterCount,
  baselineStats,
  emptyStateActions,
  emptyStateKind,
  excludeDelta,
  filterPrs,
  headerCountLabel,
  hiddenAttentionCount,
  hideApprovalsTitle,
  isRevealChipShown,
  parseRevealOnly,
  sourceFacetCount,
  prSignal,
  revealDelta,
  revealOnlyCount,
  roleFacetCounts,
  sanitizeFilterState,
  toggleAuthor,
  toggleRevealOnly,
  type EmptyStateAction,
  type FilterState,
  type RevealKey,
  type RoleFilter,
} from "../../shared/pr-filter";
import {
  basePrIndex,
  expandKeys,
  GROUP_MODES,
  groupingForJira,
  groupPrs,
  groupSelectChoice,
  orderStacks,
  OTHER_GROUP_KEY,
  parseFoldedGroups,
  type GroupMode,
  type PrGroup,
} from "../../shared/pr-group";
import { configLooksStale, hasBudgetReading, hostHealth, type HostHealth } from "../../shared/host-status";
import { createJiraStatusLoader } from "../../shared/jira-status";
import { AuthorFilterContext } from "./components/author-filter-context";
import { StaleCloseDialog } from "./components/StaleCloseDialog";
import { StaleCloseContext } from "./components/stale-close-context";
import { BasePrContext } from "./components/base-pr-context";
import { PrsByUrlContext } from "./components/linked-pr";
import { ClaudeDesktopContext, ClaudeEnabledContext, ClaudeSessionsContext, CodexAvailableContext } from "./components/claude-context";
import { WeatherBadge } from "./components/WeatherBadge";
import { UpsourceCard, UpsourceTile } from "./components/UpsourceCard";
import { isUpsource } from "../../shared/upsource";
import { byTask, mergedCount } from "../../shared/task-prs";
import { jiraBrowseUrl } from "../../shared/issue-key";
import { startLoadingShow, startRefreshShow, type RefreshShow } from "./refresh-show";
import { applyUiStyle } from "./ui-style";
import { StyleOffer } from "./components/StyleOffer";
import { NeedsYouPill, useNeedsYouPrs, usePulse, type ListedPr } from "./components/NeedsYouPill";
import {
  DEFAULT_TABLE_SORT,
  parseColumnWidths,
  type ColumnWidths,
  isTableSort,
  nextTableSort,
  sortForTable,
  type TableColumnKey,
  type TableSort,
} from "../../shared/pr-table";
import {
  DEFAULT_VIEW_MODE,
  isViewMode,
  supportsGrouping,
  usesListSort,
  type ViewMode,
} from "../../shared/view-mode";
import type {
  AgentAction,
  AgentState,
  ClaudeSessionInfo,
  DashboardResponse,
  DataCopy,
  HostError,
  JiraSource,
  JiraStatus,
  PublicConfig,
  PullRequest,
  TaskPr,
  RateLimitInfo,
  UpdateStatus,
  WeatherStatus,
} from "../../shared/types";

type SortKey = "action" | "waiting" | "active" | "newest" | "name";

// Minimum time between forced polls from `refresh()`, regardless of trigger.
// Short enough that a deliberate second press barely notices, long enough that
// a burst of presses (a fast double-tap, or CmdOrCtrl+R held) collapses to one
// network round trip instead of a chain of them.
const REFRESH_COOLDOWN_MS = 3000;

const SORT_LABELS: Record<SortKey, string> = {
  name: "By name",
  action: "Needs my action",
  waiting: "Longest waiting",
  active: "Recently active",
  newest: "Newest",
};

/**
 * The role switch's segments, in render order. A `Record` keyed by `RoleFilter`
 * rather than a hand-kept array, so a new `PrRole` fails the build here instead
 * of silently missing from the switch and from the persisted-prefs allowlist —
 * the same exhaustiveness guarantee `notify.ts` gets from `_priorityIsExhaustive`,
 * with the label as the thing that must be supplied.
 *
 * Two labels per role: the short one fits five segments side by side, the long
 * one carries the meaning and goes to `title` + `aria-label`, so the shortening
 * costs nothing to a screen reader or to someone who hovers.
 */
const ROLE_FILTER_LABELS: Record<RoleFilter, string> = {
  all: "All",
  author: "Mine",
  reviewer: "To review",
  reviewed: "Reviewed",
  team: "Team",
};
const ROLE_FILTER_TITLES: Record<RoleFilter, string> = {
  all: "All roles",
  author: "I'm the author",
  reviewer: "Waiting for my review",
  reviewed: "I already reviewed",
  team: "Asked of my team — also after a teammate reviewed it",
};
/** The buttons under an empty list (`emptyStateActions`). */
const EMPTY_ACTION_LABELS: Record<EmptyStateAction, string> = {
  clearFilters: "Clear filters",
  allRoles: "Show all roles",
  clearAll: "Clear filters and show all roles",
  showDrafts: "Show drafts",
  showIgnored: "Show ignored",
};
const ROLE_FILTERS = Object.keys(ROLE_FILTER_LABELS) as RoleFilter[];

/**
 * Natural ("numeric-aware") string compare: maximal digit runs are compared as
 * numbers, so "ENG-85256" < "ENG-102776" (85 256 < 102 776) instead of the
 * lexicographic "102776" < "85256" a plain localeCompare gives. Non-digit runs
 * compare case-insensitively. Used by the "By name" sort, whose titles are
 * usually led by a Jira key with a number.
 */
function naturalCompare(a: string, b: string): number {
  const re = /(\d+)|(\D+)/g;
  const pa = a.match(re) ?? [];
  const pb = b.match(re) ?? [];
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const xa = pa[i];
    const xb = pb[i];
    if (xa === undefined) return -1;
    if (xb === undefined) return 1;
    const na = Number(xa);
    const nb = Number(xb);
    if (Number.isNaN(na) || Number.isNaN(nb)) {
      // At least one run is non-numeric — compare the runs as text.
      const r = xa.localeCompare(xb, undefined, { sensitivity: "base" });
      if (r !== 0) return r;
    } else if (na !== nb) {
      return na - nb;
    }
  }
  return 0;
}

/**
 * Priority for the "Needs my action" sort — lower sorts higher. Ranks the PRs that
 * need your action soonest: a review requested of you that you haven't opened,
 * then PRs that came back to you after you engaged, then the rest.
 */
function actionRank(pr: PullRequest, trackComments: boolean): number {
  const isReviewer = pr.roles.includes("reviewer");
  if (isReviewer && pr.lastSeenAt === null) return 0;
  // Ranked with returnedToMe: both mean "your move on someone else's PR", and a
  // due re-review is blocking a merge, so it must not sort below plain reviewer
  // duty that nobody is waiting on yet.
  if (pr.returnedToMe || pr.myReReviewDue) return 1;
  if (isReviewer) return 2;
  if (prSignal(pr, { trackComments }) === "blocked") return 3;
  return 4;
}

type Group = PrGroup;

/** How each grouping axis is named in the Grouping control. */
const GROUP_NAMES: Record<Exclude<GroupMode, "none">, string> = {
  repo: "repo",
  issue: "issue",
  parent: "parent task",
};

/**
 * View preferences persisted across launches (renderer-side, in localStorage —
 * these are ephemeral UI choices, not app settings, so they don't belong in the
 * main-process settings file). The search box is deliberately NOT persisted: a
 * stale query on relaunch is more surprising than useful.
 */
interface ViewPrefs {
  role: RoleFilter;
  host: string;
  /** Which display variant the list is rendered in (the Finder-style switch). */
  viewMode: ViewMode;
  sortBy: SortKey;
  /**
   * The Cozy table's column sort. Kept separate from `sortBy` rather than
   * folded into it: the two answer different questions (four curated orderings
   * vs. any column, either way), and merging them would mean switching to Cozy
   * silently rewrote the Roomy sort you had chosen.
   */
  tableSort: TableSort;
  /**
   * The Cozy table's dragged column widths in rem; a column missing from the map
   * has its default (the Pull-request column's default is elastic — it takes
   * whatever the window has left over). Persisted because a dragged column
   * width that resets on every launch is worse than not being draggable at all.
   */
  tableColumnWidths: ColumnWidths;
  groupBy: GroupMode;
  /** The second level: each group split again by this ("none": flat groups). */
  thenBy: GroupMode;
  attentionOnly: boolean;
  failingOnly: boolean;
  newOnly: boolean;
  mergeableOnly: boolean;
  noReviewsOnly: boolean;
  staleOnly: boolean;
  hideApproved: boolean;
  showDrafts: boolean;
  showIgnored: boolean;
  /** A reveal chip's `only` half; absent in prefs saved before it, read as null. */
  revealOnly: RevealKey | null;
  /** The folded groups' ids, over every grouping (`parseFoldedGroups`). */
  foldedGroups: string[];
}

const PREFS_KEY = "prd:view-prefs:v1";

const DEFAULT_PREFS: ViewPrefs = {
  role: "all",
  host: "all",
  viewMode: DEFAULT_VIEW_MODE,
  sortBy: "action",
  tableSort: DEFAULT_TABLE_SORT,
  tableColumnWidths: {},
  groupBy: "repo",
  thenBy: "none",
  attentionOnly: false,
  failingOnly: false,
  newOnly: false,
  mergeableOnly: false,
  noReviewsOnly: false,
  staleOnly: false,
  hideApproved: false,
  showDrafts: false,
  showIgnored: false,
  revealOnly: null,
  foldedGroups: [],
};

/** Reads + validates persisted prefs, falling back to defaults on anything odd. */
function loadPrefs(): ViewPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const p = JSON.parse(raw) as Record<string, unknown>;
    const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
      allowed.includes(v as T) ? (v as T) : fallback;
    return {
      role: oneOf(p.role, ROLE_FILTERS, "all"),
      host: typeof p.host === "string" ? p.host : "all",
      // Both guards live in `shared` (and are unit-tested there): a stored mode
      // or column that no longer exists must fall back, not render an empty
      // list with no way back to a working view.
      viewMode: isViewMode(p.viewMode) ? p.viewMode : DEFAULT_VIEW_MODE,
      tableSort: isTableSort(p.tableSort) ? p.tableSort : DEFAULT_TABLE_SORT,
      // `parseColumnWidths` clamps every width and drops anything that isn't
      // one — so a width saved on a 4K display can't come back as a column
      // wider than a laptop screen, and a corrupt value can't come back as a
      // zero-width column. `tablePrWidthRem` is the pre-2.1 key, when only the
      // Pull-request column could be dragged; its width carries over.
      tableColumnWidths: parseColumnWidths(p.tableColumnWidths ?? { pr: p.tablePrWidthRem }),
      sortBy: oneOf(p.sortBy, ["action", "waiting", "active", "newest", "name"] as const, "action"),
      groupBy: oneOf(p.groupBy, GROUP_MODES, "repo"),
      thenBy: oneOf(p.thenBy, GROUP_MODES, "none"),
      attentionOnly: Boolean(p.attentionOnly),
      failingOnly: Boolean(p.failingOnly),
      newOnly: Boolean(p.newOnly),
      mergeableOnly: Boolean(p.mergeableOnly),
      noReviewsOnly: Boolean(p.noReviewsOnly),
      staleOnly: Boolean(p.staleOnly),
      hideApproved: Boolean(p.hideApproved),
      showDrafts: Boolean(p.showDrafts),
      showIgnored: Boolean(p.showIgnored),
      revealOnly: parseRevealOnly(p.revealOnly),
      foldedGroups: parseFoldedGroups(p.foldedGroups),
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function savePrefs(prefs: ViewPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* private mode / quota — preferences just won't persist */
  }
}

export function App() {
  const [view, setView] = useState<"dashboard" | "settings">("dashboard");
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [jiraStatus, setJiraStatus] = useState<JiraStatus | null>(null);
  // A packaged app's copy of the data folder (Windows): why settings can look reset.
  const [dataCopy, setDataCopy] = useState<DataCopy | null>(null);
  const loadJiraStatus = useMemo(() => createJiraStatusLoader((mode) => window.api.getJiraStatus(mode), setJiraStatus), []);
  const [claudeSessions, setClaudeSessions] = useState<ClaudeSessionInfo[]>([]);
  // The PR agent — null in fixture mode and until the first pull.
  const [agentState, setAgentState] = useState<AgentState | null>(null);
  const [companion, setCompanion] = useState<{ open: boolean; focus: string | null }>({ open: false, focus: null });
  const [data, setData] = useState<DashboardResponse | null>(null);
  // Monotonic count of snapshots applied — the live-dot's remount key.
  const [beat, setBeat] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const fetchingRef = useRef(false);
  // Guards `refresh()` against rapid repeats — the menu's CmdOrCtrl+R, a held
  // F5 (F5 itself excludes OS auto-repeat, but nothing stops fast manual taps),
  // and the header button all end up here. `fetchingRef` alone only blocks a
  // press that lands *during* a poll; it admits the next one the instant a poll
  // finishes, so a burst of presses would still chain forced polls — each one
  // bypasses per-host spacing and spends from an hourly GraphQL budget shared
  // with every other client on the same token.
  const lastForcedRefreshRef = useRef(0);
  // The Refresh show (refresh-show.ts): the box it plays in and the run on
  // stage.
  const listRef = useRef<HTMLDivElement>(null);
  const showRef = useRef<RefreshShow | null>(null);
  const [whatsNew, setWhatsNew] = useState<{ version: string; url: string; highlightUntil: number } | null>(null);
  const [styleOffer, setStyleOffer] = useState(false);
  // The offer waits until the app can take its clicks (`waitUntilResponsive`).
  const [styleOfferReady, setStyleOfferReady] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);

  // Persisted view preferences, read once at mount (search stays transient).
  const [boot] = useState(loadPrefs);

  // Filters
  const [search, setSearch] = useState("");
  const [role, setRole] = useState<RoleFilter>(boot.role);
  const [host, setHost] = useState(boot.host);
  // Transient like the search box: "whose PRs" is a look you take, not a view
  // you come back to, and a persisted login would hide everyone else on launch.
  const [author, setAuthor] = useState<string | null>(null);
  const authorFilter = useMemo(
    () => ({
      author,
      toggle: (login: string) => setAuthor((cur) => toggleAuthor(cur, login)),
    }),
    [author],
  );
  const [attentionOnly, setAttentionOnly] = useState(boot.attentionOnly);
  const [failingOnly, setFailingOnly] = useState(boot.failingOnly);
  const [newOnly, setNewOnly] = useState(boot.newOnly);
  const [mergeableOnly, setMergeableOnly] = useState(boot.mergeableOnly);
  const [noReviewsOnly, setNoReviewsOnly] = useState(boot.noReviewsOnly);
  const [staleOnly, setStaleOnly] = useState(boot.staleOnly);
  // The PR whose stale-close dialog is open, or null.
  const [closingPr, setClosingPr] = useState<PullRequest | null>(null);
  const [hideApproved, setHideApproved] = useState(boot.hideApproved);
  const [sortBy, setSortBy] = useState<SortKey>(boot.sortBy);
  const [groupBy, setGroupBy] = useState<GroupMode>(boot.groupBy);
  const [thenBy, setThenBy] = useState<GroupMode>(boot.thenBy);
  // "then by" the same axis, or under no grouping at all, is no split.
  const subBy: GroupMode = groupBy === "none" || thenBy === groupBy ? "none" : thenBy;
  // Display variant + the Cozy table's column sort. Not filters: they change
  // how the same rows are drawn, so `clearFilters` leaves them alone.
  const [viewMode, setViewMode] = useState<ViewMode>(boot.viewMode);
  const [tableSort, setTableSort] = useState<TableSort>(boot.tableSort);
  const [tableColumnWidths, setTableColumnWidths] = useState<ColumnWidths>(boot.tableColumnWidths);
  const onTableSort = useCallback((key: TableColumnKey) => {
    setTableSort((current) => nextTableSort(current, key));
  }, []);
  const [showDrafts, setShowDrafts] = useState(boot.showDrafts);
  const [showIgnored, setShowIgnored] = useState(boot.showIgnored);
  const [revealOnly, setRevealOnly] = useState<RevealKey | null>(boot.revealOnly);
  // Collapsed groups by id, kept across launches. A PR that needs you inside one
  // still shows: on the group's heading and in the "need you" pill.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set(boot.foldedGroups));

  // Applies a snapshot received either from the initial fetch or a live event.
  // `beat` counts arrivals so the header live-dot can remount on each one. It
  // has to be a counter, not `snapshot.fetchedAt`: that field is the *oldest*
  // per-host timestamp (poller.ts — "only as fresh as its stalest host"), so it
  // stalls at the slow host's cadence and freezes outright while a host errors.
  // Bumping it here — the single funnel for the initial paint, manual Refresh
  // and the live subscription — also keeps local optimistic `setData` edits
  // (mark-seen, ignore) from triggering a blink.
  const applySnapshot = useCallback((snapshot: DashboardResponse) => {
    setData(snapshot);
    setBeat((n) => n + 1);
    setError(null);
    setConfigError(null);
  }, []);

  // Initial paint: the main process's cached snapshot (waits for the first tick).
  const loadInitial = useCallback(async () => {
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    setLoading(true);
    try {
      const res = await window.api.getDashboard();
      if (res.ok) {
        applySnapshot(res.snapshot);
      } else if (res.kind === "config") {
        setConfigError(res.error);
        setData(null);
      } else {
        setError(res.error);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
      fetchingRef.current = false;
    }
  }, [applySnapshot]);

  // Manual "Refresh": force an immediate poll in the main process. Shared by
  // the header button, the menu's CmdOrCtrl+R and the F5 handler, so the
  // cooldown below applies uniformly no matter which one fired it.
  const refresh = useCallback(async () => {
    if (fetchingRef.current) return;
    const now = Date.now();
    if (!shouldAllowForcedRefresh(now, lastForcedRefreshRef.current, REFRESH_COOLDOWN_MS)) return;
    lastForcedRefreshRef.current = now;
    fetchingRef.current = true;
    setLoading(true);
    showRef.current?.cancel();
    const show = startRefreshShow(listRef.current);
    showRef.current = show;
    try {
      const res = await window.api.refresh();
      if (res.ok) {
        applySnapshot(res.snapshot);
      } else if (res.kind === "config") {
        setConfigError(res.error);
        setData(null);
      } else {
        setError(res.error);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      show?.finish();
      setLoading(false);
      fetchingRef.current = false;
    }
  }, [applySnapshot]);

  // Another view or screen has no such list: the show ends with it.
  useEffect(() => () => showRef.current?.cancel(), [view, viewMode]);

  // The first load plays it as well, until there is something to show. A
  // window that starts in the tray, or is hidden meanwhile, starts it when it
  // is shown. Declared after the effect above: its cleanup, which cancels,
  // must come before this one starts the next view's.
  const firstLoad = data === null && !error && !configError && !(config !== null && config.hosts.length === 0);
  useEffect(() => {
    if (!firstLoad || view !== "dashboard") return;
    let show: RefreshShow | null = null;
    const begin = () => {
      if (!document.hidden) showRef.current = show = startLoadingShow(listRef.current, viewMode);
    };
    begin();
    document.addEventListener("visibilitychange", begin);
    return () => {
      document.removeEventListener("visibilitychange", begin);
      show?.finish();
    };
  }, [firstLoad, view, viewMode]);

  // Config (interval, host list) — once.
  useEffect(() => {
    window.api
      .getConfig()
      .then((r) => {
        if (r.ok) setConfig(r.config);
        else setConfigError(r.error);
      })
      .catch(() => {});
    window.api.getWhatsNew().then(setWhatsNew).catch(() => {});
    window.api.getStyleOffer().then(setStyleOffer).catch(() => {});
    window.api.getDataCopy().then(setDataCopy).catch(() => {});
    void loadJiraStatus();
  }, [loadJiraStatus]);

  // "What's new" is lit for its first half hour only (shared/whats-new.ts);
  // past that the plain version label takes its place, even mid-session.
  useEffect(() => {
    if (!whatsNew) return;
    const timer = window.setTimeout(() => setWhatsNew(null), Math.max(0, whatsNew.highlightUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [whatsNew]);

  // The header's weather icon. Asked again on every return from Settings (the
  // city or location may have changed) and every 10 minutes after; main
  // caches the answer for 30, so most of these cost no request.
  const [weather, setWeather] = useState<WeatherStatus | null>(null);
  useEffect(() => {
    if (view !== "dashboard") return;
    const load = () => window.api.getWeather().then(setWeather).catch(() => {});
    load();
    const timer = window.setInterval(load, 10 * 60_000);
    return () => window.clearInterval(timer);
  }, [view]);

  // A sign-in done outside the app (`twg login` in a terminal) or a credential
  // that stopped working changes which grouping options exist — re-read the
  // setup state whenever a poll moves the Jira health to another state.
  const jiraHealthState = data?.jiraHealth?.state;
  useEffect(() => {
    if (!jiraHealthState) return;
    void loadJiraStatus(true);
  }, [jiraHealthState, loadJiraStatus]);

  // Subscribe to live updates first (so we don't miss an early snapshot), then
  // do the initial paint. The poller in the main process pushes a fresh snapshot
  // whenever something actually changes — no client-side polling needed.
  useEffect(() => {
    const offSnapshot = window.api.onSnapshot((snapshot) => applySnapshot(snapshot));
    const offConfigError = window.api.onConfigError((message) => {
      setConfigError(message);
      setData(null);
    });
    const offUpdateStatus = window.api.onUpdateStatus(setUpdateStatus);
    loadInitial();
    return () => {
      offSnapshot();
      offConfigError();
      offUpdateStatus();
    };
  }, [loadInitial, applySnapshot]);

  // After a long suspend (laptop sleep) repaint from the cached snapshot on wake.
  useEffect(() => {
    const onWake = () => {
      if (document.visibilityState === "visible") loadInitial();
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, [loadInitial]);

  // The agent's state: pushed while the window is visible, pulled again on
  // show, like the sessions below.
  useEffect(() => {
    const off = window.api.onAgentState(setAgentState);
    const load = () => {
      window.api.getAgentState().then(setAgentState).catch(() => {});
    };
    const onWake = () => {
      if (document.visibilityState === "visible") load();
    };
    load();
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      off();
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, []);
  // One way to an item of the agent's: the Board, its card scrolled to and
  // flashing. A request that comes while Settings are open (the tray's Show
  // agent, a clicked notification) waits for them to close: switching the view
  // out from under an edit was rejected for the shortcuts, for the same reason.
  const viewRef = useRef(view);
  viewRef.current = view;
  const [boardFocus, setBoardFocus] = useState<{ runId: string | null; n: number }>({ runId: null, n: 0 });
  const pendingAgentView = useRef<{ kind: "board"; runId: string | null } | { kind: "companion" } | null>(null);
  const focusItem = useCallback((runId?: string) => {
    if (viewRef.current === "settings") {
      pendingAgentView.current = { kind: "board", runId: runId ?? null };
      return;
    }
    setViewMode("board");
    setBoardFocus((f) => ({ runId: runId ?? null, n: f.n + 1 }));
  }, []);
  // The tray's "Show agent": the window was likely hidden, so its state is pulled
  // afresh — and with the header chip off there is no popover, so the Board.
  const showAgentCompanion = useCallback(() => {
    window.api
      .getAgentState()
      .then((s) => {
        setAgentState(s);
        if (s?.enabled && s.headerChip) setCompanion({ open: true, focus: null });
        else focusItem();
      })
      .catch(() => focusItem());
  }, [focusItem]);
  // A clicked agent notification opens its card on the Board: that is where its decision waits.
  useEffect(() => window.api.onAgentShowBoard((runId) => focusItem(runId)), [focusItem]);
  // Main asks whether the agent's diagrams parse (it has no DOM). No answer when
  // mermaid fails to load: main then posts none unchecked.
  useEffect(
    () =>
      window.api.onCheckDiagrams(({ requestId, sources }) => {
        void parseDiagrams(sources)
          .then((ok) => window.api.diagramsChecked(requestId, ok))
          .catch(() => {});
      }),
    [],
  );
  useEffect(
    () =>
      window.api.onAgentOpenCompanion(() => {
        if (viewRef.current === "settings") pendingAgentView.current = { kind: "companion" };
        else showAgentCompanion();
      }),
    [showAgentCompanion],
  );
  // Settings closed: what the agent asked for meanwhile happens now.
  useEffect(() => {
    if (view !== "dashboard" || !pendingAgentView.current) return;
    const p = pendingAgentView.current;
    pendingAgentView.current = null;
    if (p.kind === "companion") showAgentCompanion();
    else focusItem(p.runId ?? undefined);
  }, [view, focusItem, showAgentCompanion]);
  const agentAct = useCallback(async (action: AgentAction) => {
    const res = await window.api.agentAction(action);
    // The push may lag a moment behind; pull so the click shows at once.
    window.api.getAgentState().then(setAgentState).catch(() => {});
    return res;
  }, []);
  const agentContext = useMemo(
    () => ({
      state: agentState,
      act: agentAct,
      openCompanion: (runId?: string) => setCompanion({ open: true, focus: runId ?? null }),
      showBoard: () => focusItem(),
      focusItem,
    }),
    [agentState, agentAct, focusItem],
  );

  // Running Claude sessions: main pushes changes while the window is visible
  // and pushes nothing while it is hidden, so the list is pulled again on show.
  useEffect(() => {
    const off = window.api.onClaudeSessions(setClaudeSessions);
    const load = () => {
      window.api.getClaudeSessions().then(setClaudeSessions).catch(() => {});
    };
    const onWake = () => {
      if (document.visibilityState === "visible") load();
    };
    load();
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      off();
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, []);

  // Tick to refresh relative times.
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 10000);
    return () => clearInterval(id);
  }, []);

  // Persist view preferences whenever any of them change (search excluded).
  useEffect(() => {
    savePrefs({
      role,
      host,
      viewMode,
      sortBy,
      tableSort,
      tableColumnWidths,
      groupBy,
      thenBy,
      attentionOnly,
      failingOnly,
      newOnly,
      mergeableOnly,
      noReviewsOnly,
      staleOnly,
      hideApproved,
      showDrafts,
      showIgnored,
      revealOnly,
      foldedGroups: parseFoldedGroups([...collapsed]),
    });
  }, [
    role,
    host,
    viewMode,
    sortBy,
    tableSort,
    tableColumnWidths,
    groupBy,
    thenBy,
    attentionOnly,
    failingOnly,
    newOnly,
    mergeableOnly,
    noReviewsOnly,
    staleOnly,
    hideApproved,
    showDrafts,
    showIgnored,
    revealOnly,
    collapsed,
  ]);

  // Drop a persisted host filter that no longer exists in the current config,
  // so we don't silently hide every PR against a stale host.
  useEffect(() => {
    if (config && host !== "all" && !config.hosts.some((h) => h.label === host)) {
      setHost("all");
    }
  }, [config, host]);

  // A persisted "parent" grouping is meaningless once Jira is disconnected —
  // fall back to grouping by repo.
  useEffect(() => {
    const next = groupingForJira(groupBy, thenBy, jiraStatus?.configured);
    if (next.groupBy !== groupBy) setGroupBy(next.groupBy);
    if (next.thenBy !== thenBy) setThenBy(next.thenBy);
  }, [jiraStatus, groupBy, thenBy]);

  // Keyboard shortcuts. The accelerators themselves live in the application
  // menu (main process), which is what makes them work no matter which element
  // has focus and shows the user what they are; the menu forwards them here.
  useEffect(() => window.api.onOpenSettings(() => setView("settings")), []);
  // Suppressed on the Settings screen: a refresh there would spend a GraphQL
  // request and apply the snapshot behind a screen that shows none of it — no
  // feedback that anything happened. Leaving Settings first was considered and
  // rejected: unmounting it would discard an unsaved edit (a half-typed Jira
  // token, an in-progress interval change).
  useEffect(() => {
    if (view === "settings") return;
    return window.api.onRefreshRequest(() => void refresh());
  }, [refresh, view]);
  // CmdOrCtrl+1…4: the display variant. Ignored on the Settings screen, where
  // nothing would show it — the menu then gets its tick back, since Electron
  // moved it with the click.
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  useEffect(
    () =>
      window.api.onViewModeRequest((mode) => {
        if (viewRef.current === "settings") window.api.reportViewMode(viewModeRef.current).catch(() => {});
        else setViewMode(mode);
      }),
    [],
  );
  useEffect(() => {
    window.api.reportViewMode(viewMode).catch(() => {});
  }, [viewMode]);
  // CmdOrCtrl+F: the search box of whichever screen is on view — the PR list's
  // or Settings' — each marked `data-find-field`. Its text is selected, so
  // typing replaces the last query.
  useEffect(
    () =>
      window.api.onFindRequest(() => {
        const field = document.querySelector<HTMLInputElement>("input[data-find-field]");
        field?.focus();
        field?.select();
      }),
    [],
  );

  // F5 is the second Refresh shortcut. It is handled here rather than in the
  // menu because one menu item carries exactly one accelerator, and a hidden
  // duplicate item's accelerator is not reliable across platforms. The decision
  // itself (bare F5, no modifiers, no auto-repeat) lives in `shouldRefreshOnKey`
  // so it can be unit-tested without a DOM. Suppressed on the Settings screen
  // for the same reason as CmdOrCtrl+R above.
  useEffect(() => {
    if (view === "settings") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldRefreshOnKey(event)) return;
      event.preventDefault();
      void refresh();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [refresh, view]);

  // Sound pings from the main process (only when the user has sound on but
  // native notifications off — otherwise the OS notification plays its sound).
  useEffect(() => window.api.onNotifySound(() => playNotifySound()), []);

  const postSeen = useCallback(async (prs: PullRequest[]) => {
    const items = prs.map((p) => ({
      id: p.id,
      comments: p.totalComments,
      updatedAt: p.updatedAt,
      lastCommitPushedAt: p.lastCommitPushedAt,
    }));
    if (items.length === 0) return;
    const ids = new Set(items.map((i) => i.id));
    setData((prev) =>
      prev
        ? {
            ...prev,
            pullRequests: prev.pullRequests.map((p) =>
              ids.has(p.id) ? { ...p, hasNewActivity: false } : p,
            ),
          }
        : prev,
    );
    await window.api.markSeen(items).catch(() => {});
  }, []);

  const openPr = useCallback(
    (pr: PullRequest) => {
      window.api.openExternal(pr.url).catch(() => {});
      postSeen([pr]);
    },
    [postSeen],
  );

  const [toast, setToast] = useState<ToastContent | null>(null);
  const showToast = useCallback((text: string, undo?: () => void) => {
    setToast((prev) => ({ n: (prev?.n ?? 0) + 1, text, undo }));
  }, []);
  const closeToast = useCallback(() => setToast(null), []);

  // Ignore / un-ignore a PR. Updates our own copy optimistically (the main
  // process persists the change and re-applies it on the next tick).
  const setIgnored = useCallback((pr: PullRequest, next: boolean) => {
    setData((prev) =>
      prev
        ? {
            ...prev,
            pullRequests: prev.pullRequests.map((p) =>
              p.id === pr.id ? { ...p, isIgnored: next } : p,
            ),
          }
        : prev,
    );
    window.api.setIgnored(pr.id, next).catch(() => {});
  }, []);
  // An ignored PR leaves the list at once, so the toast is what says where it went.
  const toggleIgnore = useCallback(
    (pr: PullRequest) => {
      setIgnored(pr, !pr.isIgnored);
      if (pr.isIgnored) setToast(null);
      else showToast(`Ignored #${pr.number} ${pr.title}`, () => setIgnored(pr, false));
    },
    [setIgnored, showToast],
  );

  const allPrs = useMemo(() => data?.pullRequests ?? [], [data]);
  const allPrIds = useMemo(() => new Set(allPrs.map((p) => p.id)), [allPrs]);

  // The keyboard's walk over the list (pr-nav.ts): J / K and the arrows, Enter,
  // C, I. The Board is no such list: its cards are decisions with buttons.
  const afterIgnoreRef = useRef<string | null>(null);
  useEffect(() => {
    if (view === "settings" || viewMode === "board") return;
    const onKeyDown = (event: KeyboardEvent) =>
      handleListKey(event, {
        act: (action, id, next) => {
          const pr = allPrs.find((p) => p.id === id);
          if (!pr) return;
          if (action === "open") openPr(pr);
          else if (action === "ignore") {
            afterIgnoreRef.current = next;
            toggleIgnore(pr);
          } else {
            window.api
              .copyText(pr.url)
              .then(() => showToast(`Copied the link to #${pr.number}`))
              .catch(() => {});
          }
        },
      });
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [view, viewMode, allPrs, openPr, toggleIgnore, showToast]);
  // The ignored PR took the focus with it: go on from its neighbour.
  useEffect(() => {
    const next = afterIgnoreRef.current;
    afterIgnoreRef.current = null;
    if (next) selectPrIfLost(next);
  }, [allPrs]);
  // Which PR each hand-made stacked PR sits on — from every PR, not the
  // filtered ones, so a card names its base even while a filter hides it.
  const basePrs = useMemo(() => basePrIndex(allPrs), [allPrs]);

  // Whether the unread-comment channel exists at all (the `trackComments`
  // setting). Off hides the chip and the header stat, drops a stored `newOnly`,
  // and — via `hasNewActivity`, which the main process then never sets — the card
  // badge with its `Mark as seen` button. Derived ONCE: two spellings with two
  // implicit defaults would let the effect below treat an absent field as OFF
  // (silently clearing a stored filter) while the chip stayed on. Defaults to on
  // for the frame before `getConfig` answers, which is the original behavior.
  const trackComments = config?.trackComments ?? true;

  // Every PR by its URL, for a card that names one in its description.
  const prsByUrl = useMemo(
    () => ({ prs: new Map(allPrs.map((p) => [p.url.toLowerCase(), p])), trackComments, onOpen: openPr }),
    [allPrs, trackComments, openPr],
  );

  // The look (Settings › Appearance) once the config is known; the Settings
  // switch applies it at once itself.
  // Draft hatch (Settings › Display): a flag on <html>, read by `.draft-watermark`.
  const highlightDrafts = config?.highlightDrafts !== false;
  useEffect(() => {
    if (highlightDrafts) delete document.documentElement.dataset.draftHighlight;
    else document.documentElement.dataset.draftHighlight = "off";
  }, [highlightDrafts]);
  const uiStyle = config ? (config.uiStyle ?? "flat") : null;
  useEffect(() => {
    if (uiStyle !== null) applyUiStyle(uiStyle);
  }, [uiStyle]);

  // Every filter decision lives in `shared/pr-filter` so it can be unit-tested —
  // this is the whole view state that module needs.
  const filterState = useMemo<FilterState>(
    () => ({
      role,
      host,
      author,
      search,
      attentionOnly,
      failingOnly,
      newOnly,
      mergeableOnly,
      noReviewsOnly,
      staleOnly,
      hideApproved,
      showDrafts,
      showIgnored,
      revealOnly,
    }),
    [
      role,
      host,
      author,
      search,
      attentionOnly,
      failingOnly,
      newOnly,
      mergeableOnly,
      noReviewsOnly,
      staleOnly,
      hideApproved,
      showDrafts,
      showIgnored,
      revealOnly,
    ],
  );

  // A stored filter the current config invalidates — the `New comments` chip's
  // flag under `trackComments: false`, which would otherwise empty the list with
  // its chip gone from the row. The decision lives in `sanitizeFilterState`
  // (unit-tested in `shared/pr-filter`); this only applies it. It sits after
  // `filterState` because it reads it.
  useEffect(() => {
    if (!config) return;
    const sanitized = sanitizeFilterState(filterState, { trackComments });
    if (sanitized !== filterState) setNewOnly(sanitized.newOnly);
  }, [config, filterState, trackComments]);

  // The standing "is there work for me" numbers: neither ignored nor drafts, and
  // deliberately independent of the filters.
  const stats = useMemo(() => baselineStats(allPrs), [allPrs]);

  const filtered = useMemo(() => filterPrs(allPrs, filterState), [allPrs, filterState]);
  const boardPrs = useMemo(() => filtered.filter((p) => !isUpsource(p)), [filtered]);
  const boardAll = useMemo(() => allPrs.filter((p) => !isUpsource(p)), [allPrs]);

  // Chip badges are facet counts. A source chip reports how big that source is
  // under role / host / search and the reveal gate — blind to the other sources,
  // since they are OR-ed and can only add rows. A reveal chip reports the rows
  // toggling it changes — added when off, taken away when on. The exclude chip
  // reports the same delta in the other direction: rows the click removes.
  const chipCounts = useMemo(
    () => ({
      attention: sourceFacetCount(allPrs, filterState, "attention"),
      failing: sourceFacetCount(allPrs, filterState, "failing"),
      fresh: sourceFacetCount(allPrs, filterState, "fresh"),
      mergeable: sourceFacetCount(allPrs, filterState, "mergeable"),
      noReviews: sourceFacetCount(allPrs, filterState, "noReviews"),
      stale: sourceFacetCount(allPrs, filterState, "stale"),
      approved: excludeDelta(allPrs, filterState),
      drafts: revealDelta(allPrs, filterState, "drafts"),
      ignored: revealDelta(allPrs, filterState, "ignored"),
      draftsOnly: revealOnlyCount(allPrs, filterState, "drafts"),
      ignoredOnly: revealOnlyCount(allPrs, filterState, "ignored"),
    }),
    [allPrs, filterState],
  );
  const showDraftsChip = useMemo(
    () => isRevealChipShown(allPrs, filterState, "drafts"),
    [allPrs, filterState],
  );
  const showIgnoredChip = useMemo(
    () => isRevealChipShown(allPrs, filterState, "ignored"),
    [allPrs, filterState],
  );

  // Each segment compares the current filters with the default workload.
  const roleCounts = useMemo(() => roleFacetCounts(allPrs, filterState), [allPrs, filterState]);
  const baselineRoleCounts = useMemo(() => roleFacetCounts(allPrs), [allPrs]);

  // Ordering applies to the flat list and within each group alike.
  const sorted = useMemo(() => {
    const arr = [...filtered];
    switch (sortBy) {
      case "action":
        // Needs my action first, ties broken by most recent activity.
        arr.sort(
          (a, b) =>
            actionRank(a, trackComments) - actionRank(b, trackComments) ||
            b.updatedAt.localeCompare(a.updatedAt),
        );
        break;
      case "waiting":
        // Longest-waiting first — the most stale, i.e. untouched the longest
        // (oldest updatedAt). An actively-commented old PR is NOT "waiting".
        arr.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
        break;
      case "active":
        arr.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        break;
      case "newest":
        arr.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        break;
      case "name":
        // Natural (digit-aware) order by title — so a Jira key in the title
        // sorts by its number (ENG-85256 before ENG-102776) — ties broken by PR
        // number, which also keeps the order stable across refreshes.
        arr.sort(
          (a, b) => naturalCompare(a.title, b.title) || a.number - b.number,
        );
        break;
    }
    // A stack reads bottom-up wherever its first PR landed, so the PR GitHub
    // will merge first is always the one on top of the run.
    return orderStacks(arr);
  }, [filtered, sortBy, trackComments]);

  // The Cozy table's rows: the same filtered set, ordered by the active column
  // instead of by `sortBy`. Computed from `filtered` rather than from `sorted`
  // so the list sort can't leak in as a hidden second ordering.
  const tableRows = useMemo(
    () =>
      viewMode === "cozy" ? sortForTable(filtered, tableSort, { trackComments }) : ([] as PullRequest[]),
    [viewMode, filtered, tableSort, trackComments],
  );

  const groups = useMemo<Group[] | null>(() => {
    // Cozy is one flat table: a table per group would sort within each group
    // only, so the question a sortable column exists for ("the oldest PR of all
    // of them") could not be asked.
    if (!supportsGrouping(viewMode)) return null;
    // The clustering rules (repo; issue / parent with the "Other" bucket; the
    // optional "then by" split) are `groupPrs` in `shared/pr-group.ts`, pure
    // and unit-tested there. Under "By name" a group's PRs order by number.
    return groupPrs(sorted, groupBy, subBy, sortBy === "name");
  }, [sorted, groupBy, subBy, viewMode, sortBy]);

  // The style offer is a set of buttons to click, so it waits for an app that
  // answers clicks: past the first snapshot, and until main and the window
  // both answer quickly (a start keeps main busy for seconds — the first poll,
  // the session scan — and on macOS every click goes through main).
  const hasData = data !== null;
  useEffect(() => {
    if (!styleOffer || styleOfferReady || !hasData) return;
    let cancelled = false;
    void waitUntilResponsive(() => cancelled).then((ok) => {
      if (ok && !cancelled) setStyleOfferReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [styleOffer, styleOfferReady, hasData]);

  const allCollapsed =
    groups !== null && groups.length > 0 && groups.every((g) => collapsed.has(g.id));

  // Whether PR cards name their host. An Upsource review has its own mark and doesn't count.
  const severalHosts = useMemo(
    () => new Set(sorted.filter((pr) => !isUpsource(pr)).map((pr) => pr.hostLabel)).size > 1,
    [sorted],
  );
  // Every PR on the Roomy/Compact list with its group, for the "need you" pill.
  const listedPrs = useMemo<ListedPr[]>(
    () =>
      groups
        ? groups.flatMap((g) =>
            g.subgroups
              ? g.subgroups.flatMap((s) => s.prs.map((pr) => ({ pr, groupKeys: [g.id, s.id] })))
              : g.prs.map((pr) => ({ pr, groupKeys: [g.id] })),
          )
        : sorted.map((pr) => ({ pr, groupKeys: [] })),
    [groups, sorted],
  );
  const expandGroup = useCallback((keys: readonly string[]) => {
    setCollapsed((prev) => expandKeys(prev, keys));
  }, []);

  const toggleGroup = useCallback((key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // What narrows the list — sort/group are view controls, not filters, so they
  // don't count and aren't cleared, and the reveal chips are excluded on purpose
  // (see `activeFilterCount`). It also decides which empty-state story we tell,
  // so it lives in `shared` where both promises are unit-tested.
  const activeFilters = useMemo(() => activeFilterCount(filterState), [filterState]);
  const showRoleTotals = activeFilters > 0 || showDrafts || showIgnored;
  // Same rule `activeFilterCount` applies: whitespace alone filters nothing.
  const searchActive = search.trim() !== "";

  // What an empty list means. Only rendered while nothing is on screen, which is
  // what makes the `all-hidden` copy exact: with no narrowing filter active,
  // visibility is the reveal gate alone, so an empty list means every PR is a
  // draft and/or ignored. It must never claim nothing needs you while one of
  // those hidden PRs does — that leading clause is the whole reason for the
  // `hiddenAttentionCount` tally (which skips muted PRs, so the claim can't go
  // false in the other direction either).
  const emptyMessage = useMemo(() => {
    switch (emptyStateKind(filterState, allPrs.length)) {
      case "no-prs":
        return "No open pull requests where you're involved on the configured hosts.";
      case "all-hidden": {
        // One number, not an "N drafts · M ignored" split: an ignored draft is
        // both, so a split would have to pick a side for it.
        const hidden = `${allPrs.length} ${allPrs.length === 1 ? "PR is" : "PRs are"} hidden by the Drafts / Ignored chips`;
        const waiting = hiddenAttentionCount(allPrs);
        return waiting > 0
          ? `${hidden} — ${waiting} ${waiting === 1 ? "needs" : "need"} your attention.`
          : `Nothing needs you right now — ${hidden}.`;
      }
      default:
        return "No PRs match the current filters.";
    }
  }, [filterState, allPrs]);

  const clearFilters = useCallback(() => {
    setSearch("");
    setHost("all");
    setAuthor(null);
    setAttentionOnly(false);
    setFailingOnly(false);
    setNewOnly(false);
    setMergeableOnly(false);
    setNoReviewsOnly(false);
    setStaleOnly(false);
    setHideApproved(false);
    setRevealOnly(null);
  }, []);

  const emptyActions = useMemo(
    () => (filtered.length === 0 ? emptyStateActions(allPrs, filterState) : []),
    [filtered, allPrs, filterState],
  );
  const runEmptyAction = (action: EmptyStateAction) => {
    if (action === "clearFilters" || action === "clearAll") clearFilters();
    if (action === "allRoles" || action === "clearAll") setRole("all");
    if (action === "showDrafts") setShowDrafts(true);
    if (action === "showIgnored") setShowIgnored(true);
  };

  const noHosts = config !== null && config.hosts.length === 0;

  // A config read empty while the snapshot polled hosts is stale (`configLooksStale`).
  // Read again on each snapshot while it stays so: one read can fail as well.
  const staleConfig = configLooksStale(config?.hosts.length ?? null, data);
  useEffect(() => {
    if (!staleConfig) return;
    window.api
      .getConfig()
      .then((r) => {
        if (r.ok) setConfig(r.config);
      })
      .catch(() => {});
  }, [staleConfig, data]);

  if (view === "settings") {
    // The outer div is the page itself (`#root > div`), which a look may frame
    // — Creatio sets its margin to show the wallpaper around it — so the
    // screen's own `mx-auto max-w-3xl` must sit one level in, or that margin
    // wins and the screen hugs the left edge with the wallpaper beside it.
    return (
      <div>
        <div className="titlebar titlebar-strip sticky top-0 z-10 bg-canvas/80 backdrop-blur" />
        <SettingsScreen
          onClose={() => {
            setView("dashboard");
            // Refresh the host-filter list; the save already triggered a poll
            // whose snapshot arrives via the live event.
            window.api
              .getConfig()
              .then((r) => {
                if (r.ok) setConfig(r.config);
              })
              .catch(() => {});
            void loadJiraStatus();
            loadInitial();
          }}
        />
      </div>
    );
  }

  return (
    <div className="isolate px-4 pb-6">
      <WinterTree />
      {/* Header */}
      {/* No padding above the header in the page: the top gap lives INSIDE the
          sticky header, so it already sits at top 0 and doesn't shift up by
          that gap on the first pixels of scrolling before it sticks. */}
      {/* No rule under the header: its lighter tone sets it off from the list
          scrolling beneath it. */}
      <header className="titlebar sticky top-0 z-10 -mx-4 mb-2 bg-surface/70 px-4 pb-3 pt-2 backdrop-blur">
        <div className="relative flex flex-wrap items-center justify-between gap-3">
          <div className="titlebar-lead flex grow items-center gap-3">
            <span aria-hidden className="relative h-11 w-11 shrink-0 select-none">
              <img src={logoUrl} alt="" width={44} height={44} draggable={false} />
              <span className="pointer-events-none absolute inset-0 bg-[url(./assets/logo-snow.svg)] bg-contain bg-no-repeat" />
            </span>
            {/* The count sits on the title's line, after it: one row, not two,
                centred on the title's ink (capitals to baseline — the title has
                no descender), measured in pixels of the real window: the
                baseline plus a 0.203125rem lift. A box-centred line read as too
                high, a baseline-aligned one as too low. Changing the title's
                text can move its ink centre (a "q" or "p" drops it). */}
            <div className="ml-1 flex items-baseline gap-5">
              <h1 className="text-xl font-semibold text-fg">GitHub PR Dashboard</h1>
              <p className="relative -top-[0.203125rem] text-xs text-fg-subtle">
                {/* Only what the filter chips can't say. The attention / failing /
                    new-comments totals used to sit here too, counted over every PR
                    while the chips count within the current role — two numbers
                    for one name, which read as a bug. The wording rules (when
                    "of" is true) live in `headerCountLabel`. */}
                {headerCountLabel(filtered, stats.total)}
                {/* No chip covers "back to you", so it stays. */}
                {stats.returned > 0 && ` · ${stats.returned} back to you`}
                {/* Inside the count's line, so it centres on that text. */}
                <WeatherBadge weather={weather} />
              </p>
            </div>
            {/* The PR agent as a companion: what it is doing, in one chip. It
                counts toward the row's wrapping with its minimum width only and
                then grows into what is left: its live text must not push the
                controls to a second row. */}
            <AgentContext.Provider value={agentContext}>
              <AgentCompanion
                open={companion.open}
                focus={companion.focus}
                onToggle={() => setCompanion((c) => ({ open: !c.open, focus: null }))}
                onClose={() => setCompanion({ open: false, focus: null })}
                onFocus={(runId) => setCompanion({ open: true, focus: runId })}
              />
            </AgentContext.Provider>
          </div>
          <div className="titlebar-trail flex items-center gap-2 text-xs text-fg-muted">
            {/* The display-variant switch sits with Refresh: it is a view control,
                not a filter, and alone in the header's middle gap it read as
                floating. */}
            <ViewSwitch value={viewMode} onChange={setViewMode} />
            {/* One pill per host, and with two or more hosts the pills ARE the
                host filter (the "All hosts" dropdown they replaced repeated the
                same two names one row lower). The budget number and fetch time
                moved into the tooltip; the dot says what they meant. */}
            {config?.hosts.map((h) => (
              <HostPill
                key={h.label}
                label={h.label}
                rateLimit={data?.rateLimits?.find((rl) => rl.hostLabel === h.label)}
                error={data?.errors?.find((e) => e.hostLabel === h.label)}
                beat={beat}
                active={host === h.label}
                onClick={
                  config.hosts.length > 1
                    ? () => setHost((cur) => (cur === h.label ? "all" : h.label))
                    : undefined
                }
              />
            ))}
            <button
              type="button"
              onClick={refresh}
              disabled={loading}
              aria-busy={loading}
              title={loading ? "Refreshing…" : "Refresh now"}
              // The same glass as the filter chips: the old bare outline on the
              // canvas read as a disabled button.
              className={cn(
                "inline-flex items-center gap-1 rounded-md border px-3 py-1 font-medium",
                GLASS_BASE,
                GLASS_IDLE,
                "text-fg-secondary disabled:text-fg-muted",
              )}
            >
              {/* The icon spins while the poll runs instead of the label
                  changing, so the button keeps its width. `.refresh-spin` is a
                  FINITE animation (see styles.css) and the class goes away when
                  the poll ends. */}
              <span aria-hidden className={cn("inline-block leading-none", loading && "refresh-spin")}>
                ↻
              </span>
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setView("settings")}
              title="Settings"
              aria-label="Settings"
              className={cn("inline-flex items-center rounded-md border px-2 py-1", GLASS_BASE, GLASS_IDLE, "text-fg-secondary")}
            >
              <GearIcon />
            </button>
          </div>
        </div>
        {/* Toolbar: view controls (row 1) and filters (row 2). Inside the sticky
            header so the filters stay on screen while the list scrolls. */}
        {!configError && (
          <div className="mt-2 space-y-2">
            {/* Row 1 — search + how the list is viewed (sort / group / scope). */}
            <div className="flex flex-wrap items-center gap-2">
              {/* A typed query hides rows as quietly as any chip, but unlike a chip
                  it has no lit state of its own — so the box turns violet while it
                  narrows the list, and its ✕ stays put. Chromium's native cancel
                  button shows only on hover/focus, hence our own (styles.css hides
                  the native one). */}
              <div className="relative min-w-[14rem] flex-1">
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    // Esc gives the list back whole; Enter and ↓ go into what was found.
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setSearch("");
                      e.currentTarget.blur();
                    } else if (e.key === "Enter" || e.key === "ArrowDown") {
                      e.preventDefault();
                      if (viewMode !== "board") selectFirstPr();
                    }
                  }}
                  placeholder="Search by title, repo, author…"
                  data-find-field
                  className={cn(
                    "w-full rounded-md border py-1.5 pl-3 pr-8 text-sm text-fg placeholder:text-fg-faint focus:outline-none",
                    searchActive
                      ? "border-violet-500 bg-[color-mix(in_srgb,var(--color-violet-500)_10%,var(--surface))] ring-1 ring-violet-500/60 focus:border-violet-500"
                      : "border-line-strong bg-surface focus:border-sky-600",
                  )}
                />
                {search !== "" && (
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    aria-label="Clear search"
                    title="Clear search"
                    className="absolute right-1 top-1/2 -translate-y-1/2 rounded px-1.5 text-sm leading-6 text-fg-muted hover:bg-elevated hover:text-fg"
                  >
                    ✕
                  </button>
                )}
              </div>

              {/* Role is one exclusive choice, so it is a segmented switch rather
                  than chips: five buttons in one bordered group read as "pick one"
                  where separate chips would read as "combine these". It was a
                  <select> until the two clicks and the hidden labels made the one
                  filter you flip most often the slowest one to reach. */}
              <div
                role="group"
                aria-label="Role filter"
                // Styled like the header's ViewSwitch (a sunken track, the active
                // segment a raised surface), so the app's two segmented switches
                // read as one control type.
                className="inline-flex items-center gap-0.5 rounded-lg border border-line-strong bg-elevated p-0.5"
              >
                {ROLE_FILTERS.map((key) => {
                  const active = role === key;
                  const count = roleCounts[key];
                  const total = baselineRoleCounts[key];
                  const countLabel = showRoleTotals
                    ? `${count} with current filters, ${total} without filters`
                    : `${total} without filters`;
                  return (
                    <button
                      key={key}
                      type="button"
                      // Clicking the active segment goes back to `all`, so the
                      // switch is never a choice you can't undo from itself.
                      onClick={() => setRole(active && key !== "all" ? "all" : key)}
                      title={`${ROLE_FILTER_TITLES[key]} · ${countLabel}`}
                      aria-label={`${ROLE_FILTER_LABELS[key]}, ${countLabel}`}
                      aria-pressed={active}
                      className={cn(
                        "rounded-md px-2.5 py-1 text-sm whitespace-nowrap transition-colors",
                        active
                          ? "bg-surface font-medium text-fg shadow-sm"
                          : cn(count === 0 ? "text-fg-faint" : "text-fg-muted", "hover:bg-surface hover:text-fg-secondary"),
                      )}
                    >
                      {ROLE_FILTER_LABELS[key]}{" "}
                      <span className={active ? "text-fg-muted" : "text-fg-faint"}>
                        {(!showRoleTotals || count !== 0 || total !== 0) && count}
                        {showRoleTotals && <span className="text-fg-faint">({total})</span>}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Both view controls are disabled in Cozy rather than hidden: the
                  table owns the ordering (its column headers) and is flat, and a
                  control that vanished would read as a bug, where a disabled one
                  with a title says which thing took it over. */}
              <Select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortKey)}
                disabled={!usesListSort(viewMode)}
                title={
                  usesListSort(viewMode)
                    ? "Sort order"
                    : "In Cozy the column headers set the sort order"
                }
                aria-label="Sort order"
                className="rounded-md border border-line-strong bg-surface px-2 py-1.5 text-sm text-fg-secondary disabled:text-fg-faint"
              >
                {(Object.keys(SORT_LABELS) as SortKey[]).map((k) => (
                  <option key={k} value={k}>
                    Sort: {SORT_LABELS[k]}
                  </option>
                ))}
              </Select>

              {/* One control for both levels, so a narrow window's header does
                  not wrap: the second level is the menu's "Then by" section,
                  and the closed control names both ("By repo › parent task").
                  A "then:" value only sets the second level. */}
              <Select
                value={groupBy}
                onChange={(e) => {
                  const choice = groupSelectChoice(e.target.value);
                  if (choice && "thenBy" in choice) setThenBy(choice.thenBy);
                  else if (choice) setGroupBy(choice.groupBy);
                }}
                disabled={!supportsGrouping(viewMode)}
                title={
                  supportsGrouping(viewMode) ? "Grouping" : "Cozy is one flat table — no grouping"
                }
                aria-label="Grouping"
                className="rounded-md border border-line-strong bg-surface px-2 py-1.5 text-sm text-fg-secondary disabled:text-fg-faint"
              >
                <option value="none">No grouping</option>
                {(["repo", "issue", "parent"] as const)
                  .filter((m) => m !== "parent" || jiraStatus?.configured)
                  .map((m) => (
                    <option key={m} value={m}>
                      {m === groupBy && subBy !== "none"
                        ? `By ${GROUP_NAMES[m]} › ${GROUP_NAMES[subBy]}`
                        : `Group by ${GROUP_NAMES[m]}`}
                    </option>
                  ))}
                {groupBy !== "none" && (
                  <optgroup label="Then by">
                    {(["none", "repo", "issue", "parent"] as const)
                      .filter((m) => m !== groupBy && (m !== "parent" || jiraStatus?.configured))
                      .map((m) => (
                        <option key={m} value={`then:${m}`}>
                          {m === subBy ? "✓ " : "\u2003"}
                          {m === "none" ? "Nothing" : GROUP_NAMES[m][0].toUpperCase() + GROUP_NAMES[m].slice(1)}
                        </option>
                      ))}
                  </optgroup>
                )}
              </Select>

              {groups && groups.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    setCollapsed(allCollapsed ? new Set() : new Set(groups.map((g) => g.id)))
                  }
                  title={allCollapsed ? "Expand all groups" : "Collapse all groups"}
                  aria-label={allCollapsed ? "Expand all groups" : "Collapse all groups"}
                  className="inline-flex items-center rounded-md border border-line-strong bg-surface px-2.5 py-2 text-fg-muted transition-colors hover:bg-elevated hover:text-fg-secondary"
                >
                  <FoldIcon expand={allCollapsed} />
                </button>
              )}
            </div>

            {/* Row 2 — the source chips, then what applies on top of them. */}
            <div className="flex flex-wrap items-center gap-2 pt-2">
              <span className="mr-0.5 text-xs font-medium uppercase tracking-wide text-fg-muted">
                Filters
              </span>
              {/* Three groups, separated by a hairline: the five OR-ed source chips,
                  then the one chip that removes rows, then the two reveal chips,
                  each split into its label and its `only` half.
                  The source chips always render. A reveal chip goes only while it
                  is OFF and its category, measured without the other reveal chip,
                  has nothing to add (`isRevealChipShown`) — so clicking one reveal
                  chip never adds or removes the other. An ON one always stays, so
                  a persisted reveal can't hide as an invisible active filter; the
                  one click that does reflow the row is switching such a chip off
                  over an empty category, which is the chip leaving on purpose. */}
              <FilterChip
                active={attentionOnly}
                count={chipCounts.attention}
                onClick={() => setAttentionOnly((v) => !v)}
                tone="orange"
              >
                ⚠ Needs attention
              </FilterChip>
              <FilterChip
                active={failingOnly}
                count={chipCounts.failing}
                onClick={() => setFailingOnly((v) => !v)}
                tone="red"
              >
                ✗ Failing CI
              </FilterChip>
              {/* The one chip that can be absent: with `trackComments` off there is
                  no comment channel to filter on, so the chip is removed rather
                  than left at a permanent 0. */}
              {trackComments && (
                <FilterChip
                  active={newOnly}
                  count={chipCounts.fresh}
                  onClick={() => setNewOnly((v) => !v)}
                  // Amber like the card's "✦ New comments" pill and its attention
                  // stripe: new comments are one of the reasons a PR needs
                  // attention. Violet is taken on the cards by "your review".
                  tone="amber"
                >
                  ✦ New comments
                </FilterChip>
              )}
              <FilterChip
                active={mergeableOnly}
                count={chipCounts.mergeable}
                onClick={() => setMergeableOnly((v) => !v)}
                tone="green"
              >
                ✔ Ready to merge
              </FilterChip>
              <FilterChip
                active={noReviewsOnly}
                count={chipCounts.noReviews}
                onClick={() => setNoReviewsOnly((v) => !v)}
              >
                ◷ No reviews yet
              </FilterChip>
              {/* Shown while it holds a PR or is on — a 0 badge on a chip most
                  dashboards never need would only crowd the row. */}
              {(staleOnly || chipCounts.stale > 0) && (
                <FilterChip
                  active={staleOnly}
                  count={chipCounts.stale}
                  title="PRs open longer than the stale threshold (Settings → General → Behavior)"
                  onClick={() => setStaleOnly((v) => !v)}
                >
                  🕸 Stale
                </FilterChip>
              )}
              <span aria-hidden className="mx-1 h-5 w-px self-center bg-fg-faint" />
              {/* The one chip that REMOVES rows: PRs you approved and that aren't
                  asking for you again. Its count is the rows it hides (or would),
                  dropped at 0 so "(0)" doesn't read as "hides everything". */}
              <FilterChip
                active={hideApproved}
                count={chipCounts.approved}
                showCount={chipCounts.approved > 0}
                title={hideApprovalsTitle(hideApproved, chipCounts.approved)}
                onClick={() => setHideApproved((v) => !v)}
                tone="green"
              >
                ✓ Hide my approvals
              </FilterChip>
              {(showDraftsChip || showIgnoredChip) && (
                <span aria-hidden className="mx-1 h-5 w-px self-center bg-fg-faint" />
              )}
              {/* Each reveal chip is split: the label adds its category, the
                  `only` half shows that category alone (`revealOnly`). */}
              {showDraftsChip && (
                <RevealChip
                  label="Drafts"
                  noun="drafts"
                  active={showDrafts}
                  count={chipCounts.drafts}
                  onClick={() => setShowDrafts((v) => !v)}
                  onlyActive={revealOnly === "drafts"}
                  onlyCount={chipCounts.draftsOnly}
                  onOnly={() => setRevealOnly((v) => toggleRevealOnly(v, "drafts"))}
                />
              )}
              {showIgnoredChip && (
                <RevealChip
                  label="Ignored"
                  noun="ignored PRs"
                  active={showIgnored}
                  count={chipCounts.ignored}
                  onClick={() => setShowIgnored((v) => !v)}
                  onlyActive={revealOnly === "ignored"}
                  onlyCount={chipCounts.ignoredOnly}
                  onOnly={() => setRevealOnly((v) => toggleRevealOnly(v, "ignored"))}
                />
              )}
              {/* The author filter has no control of its own — it is set by a
                  click on an author — so while it is on, this chip is what shows
                  it and switches it off. Last in the row, so its arrival doesn't
                  slide the chips in front of it. */}
              {author !== null && (
                <>
                  <span aria-hidden className="mx-1 h-5 w-px self-center bg-line" />
                  <FilterChip
                    active
                    title="Show PRs by every author"
                    onClick={() => setAuthor(null)}
                  >
                    Author: {author} ✕
                  </FilterChip>
                </>
              )}
              {activeFilters > 0 && (
                <button
                  type="button"
                  onClick={clearFilters}
                  title="Resets the filters that hide rows. Drafts and Ignored stay as they are: they add rows, so clearing them would shrink the list."
                  className="ml-auto rounded-md border border-line-strong bg-surface px-3 py-1.5 text-sm text-fg-muted transition-colors hover:bg-elevated hover:text-fg-secondary"
                >
                  ✕ Clear filters ({activeFilters})
                </button>
              )}
            </div>
          </div>
        )}
      </header>

      {/* Config error */}
      {configError && (
        <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-600/40 dark:bg-amber-950/40 dark:text-amber-200">
          <p className="font-semibold">Configuration required</p>
          <p className="mt-1 whitespace-pre-wrap text-amber-700 dark:text-amber-100/90">
            {configError}
          </p>
        </div>
      )}

      {/* A packaged app's copy of the data folder — shown above everything that
          reads settings, since it is the reason they can look reset. */}
      {dataCopy && <DataCopyBanner copy={dataCopy} onHide={() => setDataCopy(null)} />}

      {/* Fetch error */}
      {error && (
        <div className="mb-4 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-600/40 dark:bg-red-950/40 dark:text-red-200">
          Failed to fetch data: {error}
        </div>
      )}

      {/* Per-host errors */}
      {/* A spent GraphQL budget is a wait, not a failure: the account's budget is
          shared with every gh client, the PRs below are the last good fetch, and
          the poller fetches again right after the reset — so amber, with the time. */}
      {data?.errors?.map((e) =>
        e.rateLimitedUntil !== undefined ? (
          <div
            key={e.hostLabel}
            className="mb-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-600/40 dark:bg-amber-950/30 dark:text-amber-200"
          >
            <span className="font-semibold">{e.hostLabel}:</span> {e.message}{" "}
            {e.rateLimitedUntil
              ? `Next update at ${new Date(e.rateLimitedUntil).toLocaleTimeString()}, showing the last fetched data.`
              : "Showing the last fetched data."}
          </div>
        ) : (
          <div
            key={e.hostLabel}
            className="mb-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-600/40 dark:bg-red-950/30 dark:text-red-200"
          >
            <span className="font-semibold">{e.hostLabel}:</span> {e.message}
          </div>
        ),
      )}

      {/* Rejected Jira credentials — shown in every grouping, since issue titles
          and the issue grouping need Jira too, and only the user can fix it. */}
      {data?.jiraHealth?.state === "auth" && (
        <JiraAuthBanner
          source={data.jiraHealth.source ?? "token"}
          onOpenSettings={() => setView("settings")}
        />
      )}
      {/* Jira parent-enrichment health — explain a failed/empty pass rather than
          leaving "Group by parent task" silently empty. */}
      {data?.jiraHealth?.state === "error" && groupBy === "parent" && (
        <div className="mb-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-600/40 dark:bg-red-950/30 dark:text-red-200">
          <span className="font-semibold">Jira:</span> couldn&apos;t resolve parent tasks
          {data.jiraHealth.message ? ` — ${data.jiraHealth.message}` : ""}. Parent grouping may be incomplete.
        </div>
      )}
      {data?.jiraHealth?.state === "empty" && groupBy === "parent" && (
        <div className="mb-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-600/40 dark:bg-amber-950/30 dark:text-amber-200">
          <span className="font-semibold">Jira:</span> connected, but no parent tasks resolved for the current
          PRs.{" "}
          {data.jiraHealth.source === "twg" ? (
            <>Your Atlassian account may not see these issues, or they may not be Jira subtasks.</>
          ) : (
            <>
              Check the token has the <code>read:jira-work</code> scope, or these PRs may not be Jira subtasks.
            </>
          )}
        </div>
      )}


      {/* No hosts configured yet — guide to Settings. */}
      {!configError && noHosts && (
        <div className="rounded-lg border border-line bg-surface/40 p-8 text-center text-sm text-fg-muted">
          <p>No repositories configured yet.</p>
          <button
            type="button"
            onClick={() => setView("settings")}
            className="mt-3 rounded-md border border-sky-500/60 bg-sky-500/15 px-3 py-1.5 text-sm font-medium text-sky-700 dark:text-sky-200 hover:bg-sky-500/25"
          >
            Open Settings
          </button>
        </div>
      )}

      {/* Content */}
      {!configError && !noHosts && data && filtered.length === 0 && (
        <div className="rounded-lg border border-line bg-surface/40 p-8 text-center text-sm text-fg-subtle">
          <p>{emptyMessage}</p>
          {emptyActions.length > 0 && (
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              {emptyActions.map((action) => (
                <button
                  key={action}
                  type="button"
                  onClick={() => runEmptyAction(action)}
                  className="rounded-md border border-line-strong bg-surface px-3 py-1.5 text-sm text-fg-secondary transition-colors hover:bg-elevated"
                >
                  {EMPTY_ACTION_LABELS[action]}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {!configError && !data && !error && (
        <div className="loading-note p-8 text-center text-sm text-fg-subtle">Loading…</div>
      )}

      <AgentContext.Provider value={agentContext}>
      <ClaudeEnabledContext.Provider value={config?.claudeEnabled ?? false}>
      <ClaudeDesktopContext.Provider value={config?.claudeDesktop ?? false}>
      <CodexAvailableContext.Provider value={config?.codexAvailable ?? false}>
      <ClaudeSessionsContext.Provider value={claudeSessions}>
      <AuthorFilterContext.Provider value={authorFilter}>
      <StaleCloseContext.Provider value={setClosingPr}>
      <BasePrContext.Provider value={basePrs}>
      <PrsByUrlContext.Provider value={prsByUrl}>
      {/* No box of its own (`display: contents`) but while the show plays. */}
      <div ref={listRef} className="refresh-list">
      {viewMode === "board" ? (
        // The Board is the PR agent's work: Upsource reviews are not on it.
        <PrBoard prs={boardPrs} all={boardAll} byTask={Boolean(jiraStatus?.configured)} jiraBaseUrl={jiraStatus?.baseUrl ?? null} onOpen={openPr} focus={boardFocus} onClearFilters={clearFilters} onOpenSettings={() => setView("settings")} />
      ) : viewMode === "cozy" ? (
        tableRows.length > 0 && (
          <PrTable
            prs={tableRows}
            sort={tableSort}
            onSort={onTableSort}
            columnWidths={tableColumnWidths}
            onColumnWidthsChange={setTableColumnWidths}
            jiraBaseUrl={jiraStatus?.baseUrl ?? null}
            trackComments={trackComments}
            onOpen={openPr}
            onMarkSeen={(p) => postSeen([p])}
            onToggleIgnore={toggleIgnore}
          />
        )
      ) : groups ? (
        <div className="pointer-events-none">
          {groups.map(function renderGroup(g: Group, _i: number, _all: unknown, outer?: Group): ReactElement {
            const isCollapsed = collapsed.has(g.id);
            const attention = g.prs.filter((p) => p.needsAttention).length;
            const sub = outer !== undefined;
            // The level grouped by parent task names the cluster the cards'
            // parent hint is relative to; "Other" is no cluster.
            const parentLevel = [g, outer].find((x) => x?.mode === "parent");
            // A cluster of the parent grouping shows its PRs by task, unless
            // it is split again; "Other" mixes unrelated tasks and stays flat.
            const tasks = g.mode === "parent" && g.key !== OTHER_GROUP_KEY && !g.subgroups ? (data?.taskPrs ?? []) : undefined;
            const merged = tasks ? mergedCount(g.prs, tasks) : 0;
            // A Jira-keyed heading opens its key in Jira, the epic's included.
            // The pill sits between two halves of the toggle, since a button
            // can't hold another one.
            const keyUrl = g.mode !== "repo" && g.key !== OTHER_GROUP_KEY ? jiraBrowseUrl(jiraStatus?.baseUrl ?? null, g.key) : null;
            const heading = keyUrl ? g.label.slice(g.key.length).replace(/^ · /, "") : g.label;
            return (
              <section key={g.id} className={sub ? (isCollapsed ? "mb-1" : "mb-4") : isCollapsed ? "mb-3" : "mb-8"}>
                {/* "Explain all" sits right after the PR count but outside the
                    toggle: a button inside a button is invalid and its click
                    would fold the group too. Only the heading button folds it:
                    the empty rest of the row showed no pointer and no sign of
                    being clickable, so a stray click there folded the group. */}
                <div className="flex items-center gap-2 *:pointer-events-auto">
                  {keyUrl && (
                    <>
                      <button
                        type="button"
                        onClick={() => toggleGroup(g.id)}
                        aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${g.label}`}
                        aria-expanded={!isCollapsed}
                        className={cn("cursor-pointer rounded-md hover:bg-elevated/40", sub ? "py-1" : "py-2")}
                      >
                        <ChevronIcon collapsed={isCollapsed} />
                      </button>
                      <JiraKeyPill issueKey={g.key} url={keyUrl} top={g.mode === "parent"} />
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => toggleGroup(g.id)}
                    aria-expanded={!isCollapsed}
                    className={cn(
                      "flex min-w-0 cursor-pointer items-center gap-2 rounded-md pr-2 text-left hover:bg-elevated/40",
                      sub ? "py-1" : "py-2",
                    )}
                  >
                    {!keyUrl && <ChevronIcon collapsed={isCollapsed} />}
                    {g.hostLabel && (
                      <span className="rounded bg-elevated px-1.5 py-0.5 text-[11px] font-medium uppercase tracking-wide text-fg-subtle">
                        {g.hostLabel}
                      </span>
                    )}
                    {sub ? (
                      <h3 className="truncate text-sm font-medium text-fg-muted" title={g.label}>
                        {heading}
                      </h3>
                    ) : (
                      <h2 className="truncate text-sm font-semibold text-fg-secondary" title={g.label}>
                        {heading}
                      </h2>
                    )}
                    <span className="rounded-full border border-line-strong px-2 py-0.5 text-xs text-fg-muted">
                      {merged > 0 ? `${g.prs.length} open · ${merged} merged` : g.prs.length}
                    </span>
                    {isCollapsed && <FoldedNeedsYou prs={g.prs} />}
                    {isCollapsed && attention > 0 && (
                      <span
                        className="rounded-full bg-red-500/15 px-2 py-0.5 text-xs font-medium text-red-600 dark:text-red-300"
                        title={`${attention} PR(s) need attention`}
                      >
                        ⚠ {attention}
                      </span>
                    )}
                  </button>
                  {g.mode !== "repo" && <GroupClaudeButton groupKey={g.key} prs={g.prs} />}
                </div>
                {!isCollapsed &&
                  (g.subgroups ? (
                    // Subgroups hang off a rule under their group's heading, so
                    // the two levels read apart without a second heading size.
                    <div className="mt-2 ml-2 border-l border-line pl-4">
                      {g.subgroups.map((s, i, all) => renderGroup(s, i, all, g))}
                    </div>
                  ) : (
                    <PrList
                      prs={g.prs}
                      tasks={tasks}
                      mode={viewMode}
                      className={sub ? "mt-2" : "mt-3 pl-2"}
                      showHost={severalHosts}
                      hideRepo={g.mode === "repo" || outer?.mode === "repo"}
                      parentGroupKey={
                        parentLevel && parentLevel.key !== OTHER_GROUP_KEY ? parentLevel.key : null
                      }
                      jiraBaseUrl={jiraStatus?.baseUrl ?? null}
                      trackComments={trackComments}
                      onOpen={openPr}
                      onMarkSeen={(p) => postSeen([p])}
                      onToggleIgnore={toggleIgnore}
                    />
                  ))}
              </section>
            );
          })}
        </div>
      ) : (
        <PrList
          prs={sorted}
          mode={viewMode}
          showHost={severalHosts}
          jiraBaseUrl={jiraStatus?.baseUrl ?? null}
          trackComments={trackComments}
          onOpen={openPr}
          onMarkSeen={(p) => postSeen([p])}
          onToggleIgnore={toggleIgnore}
        />
      )}
      </div>
      {(viewMode === "roomy" || viewMode === "compact") && (
        <NeedsYouOffscreen listed={listedPrs} collapsed={collapsed} onExpand={expandGroup} />
      )}
      </PrsByUrlContext.Provider>
      </BasePrContext.Provider>
      </StaleCloseContext.Provider>
      </AuthorFilterContext.Provider>
      {closingPr && (
        <StaleCloseDialog
          pr={closingPr}
          jiraConfigured={jiraStatus?.configured ?? false}
          onDismiss={() => setClosingPr(null)}
        />
      )}
      </ClaudeSessionsContext.Provider>
      </CodexAvailableContext.Provider>
      </ClaudeDesktopContext.Provider>
      </ClaudeEnabledContext.Provider>
      </AgentContext.Provider>

      {toast && <ActionToast key={toast.n} toast={toast} onClose={closeToast} />}

      {styleOffer && styleOfferReady && config && (
        <StyleOffer
          current={config.uiStyle ?? "flat"}
          onPick={(style) => {
            applyUiStyle(style);
            window.api.setUiStyle(style).catch(() => {});
            setConfig((c) => (c ? { ...c, uiStyle: style } : c));
          }}
          onClose={() => {
            setStyleOffer(false);
            window.api.dismissStyleOffer().catch(() => {});
          }}
        />
      )}

      <div className="pointer-events-none fixed bottom-2 right-3 z-10 flex items-center gap-2 text-[11px]">
        {whatsNew && (
          <button
            type="button"
            onClick={() => {
              window.api.openExternal(whatsNew.url).catch(() => {});
              window.api.dismissWhatsNew().catch(() => {});
              setWhatsNew(null);
            }}
            // Opaque: it floats over the list, and a translucent fill let the
            // rows underneath show through the label.
            className="pointer-events-auto rounded-md border border-sky-500/60 bg-sky-50 px-2 py-0.5 font-medium text-sky-700 shadow-md transition-colors hover:bg-sky-100 dark:bg-sky-950 dark:text-sky-200 dark:hover:bg-sky-900"
          >
            What&apos;s new in v{whatsNew.version}
          </button>
        )}
        {updateStatus?.state === "downloading" && (
          <span className={FLOATING_PILL}>
            Downloading v{updateStatus.version}… {updateStatus.percent}%
          </span>
        )}
        {updateStatus?.state === "downloaded" && (
          <span className={FLOATING_PILL}>Restarting to install v{updateStatus.version}…</span>
        )}
        {updateStatus?.state === "error" && (
          // pointer-events-auto: the row is click-through, and a span that
          // gets no hover never shows its title — the only place the reason is.
          <span className={`${FLOATING_PILL} pointer-events-auto cursor-help`} title={updateStatus.message}>
            Update failed
          </span>
        )}
        {/* The What's new button already names the version, so the bare one
            shows only without it. */}
        {data?.version && !whatsNew && <span className={FLOATING_PILL}>v{data.version}</span>}
      </div>
    </div>
  );
}

/**
 * The bottom-right status labels (version, update progress): framed and opaque,
 * since they float over the list and a bare translucent label let the rows
 * underneath show through it.
 */
const FLOATING_PILL =
  "rounded-md border border-line-strong bg-surface px-2 py-0.5 text-fg-muted shadow-md";

/**
 * A grid of PRs in the current card size — Roomy's full cards or Compact's
 * tiles. One component rather than the branch written twice, because the flat
 * list and every group render the same thing and a copy would let them drift
 * (the grouped grid already carried its own column counts before this).
 *
 * The column counts are the whole difference between the two modes: Roomy fits
 * two cards on a laptop, Compact five — which is what "see many PRs on a small
 * screen" means in practice. `mode` is the full `ViewMode` and Cozy simply never
 * reaches here (it renders `PrTable`), so a new mode fails at the switch below
 * rather than silently falling back to cards.
 */
function PrList({
  prs,
  tasks,
  mode,
  className,
  showHost = false,
  hideRepo = false,
  parentGroupKey = null,
  jiraBaseUrl,
  trackComments,
  onOpen,
  onMarkSeen,
  onToggleIgnore,
}: {
  prs: PullRequest[];
  /** Set inside a parent-task cluster: the tasks' other PRs, and the cue to show the PRs by task. */
  tasks?: TaskPr[];
  mode: ViewMode;
  className?: string;
  /** Roomy cards name their host: the list mixes several. */
  showHost?: boolean;
  hideRepo?: boolean;
  /** The "group by parent task" cluster this grid renders, or null outside one. */
  parentGroupKey?: string | null;
  jiraBaseUrl: string | null;
  trackComments: boolean;
  onOpen: (pr: PullRequest) => void;
  onMarkSeen: (pr: PullRequest) => void;
  onToggleIgnore: (pr: PullRequest) => void;
}) {
  if (mode === "compact") {
    return (
      <div
        data-pr-grid="compact"
        className={cn(
          "grid gap-1.5 grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6 3xl:grid-cols-8 4xl:grid-cols-10",
          className,
        )}
      >
        {(tasks ? byTask(prs) : prs).map((pr) =>
          isUpsource(pr) ? (
            <UpsourceTile key={pr.id} pr={pr} hideRepo={hideRepo} onOpen={onOpen} onToggleIgnore={onToggleIgnore} />
          ) : (
          <PrTile
            key={pr.id}
            pr={pr}
            hideRepo={hideRepo}
            trackComments={trackComments}
            onOpen={onOpen}
            onToggleIgnore={onToggleIgnore}
          />
          ),
        )}
      </div>
    );
  }
  const renderCard = (pr: PullRequest) =>
    isUpsource(pr) ? (
      <UpsourceCard
        key={pr.id}
        pr={pr}
        hideRepo={hideRepo}
        parentGroupKey={parentGroupKey}
        hideIssueKey={tasks !== undefined}
        jiraBaseUrl={jiraBaseUrl}
        onOpen={onOpen}
        onMarkSeen={onMarkSeen}
        onToggleIgnore={onToggleIgnore}
      />
    ) : (
      <PrCard
        key={pr.id}
        pr={pr}
        showHost={showHost}
        hideRepo={hideRepo}
        parentGroupKey={parentGroupKey}
        hideIssueKey={tasks !== undefined}
        jiraBaseUrl={jiraBaseUrl}
        trackComments={trackComments}
        onOpen={onOpen}
        onMarkSeen={onMarkSeen}
        onToggleIgnore={onToggleIgnore}
      />
    );
  if (tasks) {
    return <TaskBlocks prs={prs} taskPrs={tasks} parentGroupKey={parentGroupKey} className={className} jiraBaseUrl={jiraBaseUrl} renderCard={renderCard} />;
  }
  return (
    <div
      data-pr-grid="roomy"
      className={cn(
        "grid gap-2.5 md:grid-cols-2 2xl:grid-cols-3 3xl:grid-cols-4 4xl:grid-cols-5",
        className,
      )}
    >
      {prs.map(renderCard)}
    </div>
  );
}

/** Where a new Atlassian API token is created. */
const ATLASSIAN_API_TOKENS_URL = "https://id.atlassian.com/manage-profile/security/api-tokens";

/**
 * Windows keeps a packaged app's writes under %APPDATA% in that package's own
 * copy, so PR Dashboard started from Claude Desktop saves its settings where
 * the Start menu's PR Dashboard never looks (`main/data-copy.ts`). Inside that
 * copy, the way out is starting the app from the Start menu; outside it, the
 * copy is where settings that look reset went. Hidden for this run only.
 */
function DataCopyBanner({ copy, onHide }: { copy: DataCopy; onHide: () => void }) {
  const btn =
    "ml-2 rounded-md border border-amber-300 bg-white/60 px-2 py-0.5 text-xs font-medium hover:bg-white dark:border-amber-600/50 dark:bg-transparent dark:hover:bg-amber-900/40";
  return (
    <div className="mb-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-600/40 dark:bg-amber-950/30 dark:text-amber-200">
      {copy.where === "inside" ? (
        <>
          <span className="font-semibold">Started from {copy.appName}.</span> Windows keeps a separate copy of PR
          Dashboard&apos;s data for apps started from {copy.appName}, so these settings are not the ones the Start
          menu, the desktop shortcut, sign-in or an update open. Quit and start PR Dashboard from the Start menu.
        </>
      ) : (
        <>
          <span className="font-semibold">{copy.appName} keeps another copy of your settings.</span> PR Dashboard
          was once started from {copy.appName}, and Windows kept what it saved there apart (last changed{" "}
          {new Date(copy.changedAt).toLocaleString()}). If your settings look reset, they are in that copy.
        </>
      )}
      <button type="button" className={btn} onClick={() => window.api.showDataCopy().catch(() => {})}>
        Show folder
      </button>
      <button type="button" className={btn} onClick={onHide}>
        Hide
      </button>
    </div>
  );
}

/**
 * Says that Jira or twg rejected the credentials and offers the one action that
 * fixes it: a new API token, or `twg login` in a terminal. The app cannot reissue
 * either itself — Atlassian has no API that creates a user's API token, and the
 * twg sign-in is interactive.
 */
function JiraAuthBanner({ source, onOpenSettings }: { source: JiraSource; onOpenSettings: () => void }) {
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginStarted, setLoginStarted] = useState(false);
  const btn =
    "ml-2 rounded-md border border-red-300 bg-white/60 px-2 py-0.5 text-xs font-medium hover:bg-white dark:border-red-600/50 dark:bg-transparent dark:hover:bg-red-900/40";
  const signIn = () => {
    setLoginError(null);
    window.api
      .twgLogin()
      .then((r) => {
        if (r.ok) setLoginStarted(true);
        else setLoginError(r.error ?? "Could not open a terminal.");
      })
      .catch((e) => setLoginError((e as Error).message));
  };
  return (
    <div className="mb-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-600/40 dark:bg-red-950/30 dark:text-red-200">
      <span className="font-semibold">Jira:</span>{" "}
      {source === "twg" ? (
        <>
          twg is not signed in to Atlassian, so issue titles and parent tasks can&apos;t be resolved.
          <button type="button" className={btn} onClick={signIn}>
            Sign in with twg
          </button>
          {loginStarted && !loginError && (
            <span className="ml-2 text-xs">Finish the sign-in in the terminal — the dashboard picks it up on its next refresh.</span>
          )}
          {loginError && (
            <span className="ml-2 text-xs">
              {loginError} Run <code>twg login --force</code> in a terminal.
            </span>
          )}
        </>
      ) : (
        <>
          Jira rejected your API token — it may have expired or been revoked. Create a new one and paste it in
          Settings.
          <button
            type="button"
            className={btn}
            onClick={() => window.api.openExternal(ATLASSIAN_API_TOKENS_URL).catch(() => {})}
          >
            Create a new token
          </button>
          <button type="button" className={btn} onClick={onOpenSettings}>
            Open Settings
          </button>
        </>
      )}
    </div>
  );
}

/** Chevrons pointing apart (expand) or toward the middle (collapse). */
function FoldIcon({ expand }: { expand: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {expand ? (
        <>
          <path d="m7 15 5 5 5-5" />
          <path d="m7 9 5-5 5 5" />
        </>
      ) : (
        <>
          <path d="m7 20 5-5 5 5" />
          <path d="m7 4 5 5 5-5" />
        </>
      )}
    </svg>
  );
}

function ChevronIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={cn(
        "shrink-0 text-fg-muted transition-transform",
        collapsed ? "-rotate-90" : "rotate-0",
      )}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

/**
 * A chip's colour, used by both the lit look (`CHIP_TONE_ACTIVE`) and the idle
 * label (`CHIP_TONE_IDLE_TEXT`). Both maps hold full literal class strings so
 * Tailwind keeps them.
 *
 * Needs attention is orange and New comments amber: new comments are one of the
 * reasons a PR needs attention, so the two chips share a warm family, yet they
 * sit side by side and must not read as the same chip.
 */
type ChipTone = "sky" | "orange" | "amber" | "red" | "green";

const CHIP_TONE_ACTIVE: Record<ChipTone, string> = {
  // The tint is mixed into the surface colour rather than laid over it at 15%
  // alpha, so the chip stays opaque over the header's sky.
  sky: "border-sky-500/60 bg-[color-mix(in_srgb,var(--color-sky-500)_15%,var(--surface))] text-sky-700 dark:text-sky-200",
  orange: "border-orange-500/60 bg-[color-mix(in_srgb,var(--color-orange-500)_15%,var(--surface))] text-orange-700 dark:text-orange-200",
  amber: "border-amber-500/60 bg-[color-mix(in_srgb,var(--color-amber-500)_15%,var(--surface))] text-amber-700 dark:text-amber-200",
  red: "border-red-500/60 bg-[color-mix(in_srgb,var(--color-red-500)_15%,var(--surface))] text-red-700 dark:text-red-200",
  green: "border-emerald-500/60 bg-[color-mix(in_srgb,var(--color-emerald-500)_15%,var(--surface))] text-emerald-700 dark:text-emerald-200",
};

/**
 * The text colour of a chip that is off but has rows to show: the tone says
 * what the chip is about before it is clicked, while the fill and border stay
 * the plain idle ones, so only a lit chip reads as a coloured block. A chip at
 * 0 stays grey instead, so "nothing here" still reads differently from "off".
 * The tone is mixed with `--fg-subtle`: at full strength it was the lit chip's
 * own text colour (dark 300 vs 200), and an off chip read as already on.
 * Orange and amber start from the 800 shade in the light theme: at 700 they
 * fell below 4.5:1 on the hover fill (`bg-elevated`).
 */
const CHIP_TONE_IDLE_TEXT: Record<ChipTone, string> = {
  sky: "text-[color-mix(in_srgb,var(--color-sky-700)_60%,var(--fg-subtle))] dark:text-[color-mix(in_srgb,var(--color-sky-300)_55%,var(--fg-subtle))]",
  orange: "text-[color-mix(in_srgb,var(--color-orange-800)_60%,var(--fg-subtle))] dark:text-[color-mix(in_srgb,var(--color-orange-300)_55%,var(--fg-subtle))]",
  amber: "text-[color-mix(in_srgb,var(--color-amber-800)_60%,var(--fg-subtle))] dark:text-[color-mix(in_srgb,var(--color-amber-300)_55%,var(--fg-subtle))]",
  red: "text-[color-mix(in_srgb,var(--color-red-700)_60%,var(--fg-subtle))] dark:text-[color-mix(in_srgb,var(--color-red-300)_55%,var(--fg-subtle))]",
  green: "text-[color-mix(in_srgb,var(--color-emerald-700)_60%,var(--fg-subtle))] dark:text-[color-mix(in_srgb,var(--color-emerald-300)_55%,var(--fg-subtle))]",
};

/**
 * A filter chip with its facet count. `count` is the size of the chip's source
 * within the other narrowing (source chips) or the rows toggling it changes
 * (reveal and exclude chips). A chip at 0 is dimmed but always stays clickable:
 * every chip's state is a persisted preference, so it must be switchable in both
 * directions no matter what the current list looks like. `cn` is a plain join
 * with no tailwind-merge, so a class is only emitted when it can apply — two
 * competing `hover:bg-*` rules would be resolved by stylesheet order, not by
 * which one we meant.
 */
/**
 * The raised look shared by the filter chips and the header buttons: an inner
 * highlight on the top edge and a soft drop shadow. Fills are opaque — the
 * header's sky (snow, rain, stars) moves behind the controls, and a translucent fill let
 * them show through the buttons.
 */
const GLASS_BASE =
  "transition-colors shadow-[inset_0_1px_0_rgb(255_255_255/0.14),0_1px_3px_rgb(0_0_0/0.12)]";
/**
 * The fill of a button that isn't lit — a chip that is off, or Refresh /
 * Settings. No text colour here: `cn` is a plain join, so the caller's would
 * fight it on stylesheet order.
 */
const GLASS_IDLE = "border-line-strong bg-surface hover:bg-elevated";

function FilterChip({
  active,
  count,
  showCount = true,
  title,
  onClick,
  children,
  tone = "sky",
}: {
  active: boolean;
  /** Omitted for a chip with no badge — the author chip, whose rows are the list itself. */
  count?: number;
  showCount?: boolean;
  title?: string;
  onClick: () => void;
  children: React.ReactNode;
  tone?: ChipTone;
}) {
  const empty = count === 0;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={title}
      className={cn(
        "rounded-md border px-3 py-1.5 text-sm",
        GLASS_BASE,
        // Dimmed by its text, not by opacity: a half-transparent chip let the
        // sky behind it show through.
        active ? CHIP_TONE_ACTIVE[tone] : cn(GLASS_IDLE, empty ? "text-fg-faint" : CHIP_TONE_IDLE_TEXT[tone]),
      )}
    >
      {children}
      {showCount && count !== undefined && ` (${count})`}
    </button>
  );
}

/**
 * A reveal chip with its `only` half, drawn as one split button (`data-split`,
 * so every look keeps the inner corners square). The label half is the
 * additive toggle and carries its delta badge; the `only` half shows the
 * category alone and says in its title how many rows that leaves. While the
 * `only` half is on, the label's badge is the rows on screen (`revealOnlyCount`)
 * rather than its delta, which is then 0 — a lit `only` beside `Ignored (0)` over
 * two ignored cards read as a bug.
 */
function RevealChip({
  label,
  noun,
  active,
  count,
  onClick,
  onlyActive,
  onlyCount,
  onOnly,
}: {
  label: string;
  noun: string;
  active: boolean;
  count: number;
  onClick: () => void;
  onlyActive: boolean;
  onlyCount: number;
  onOnly: () => void;
}) {
  const half = (on: boolean, empty: boolean) =>
    cn(
      "border py-1.5 text-sm",
      GLASS_BASE,
      on ? CHIP_TONE_ACTIVE.sky : cn(GLASS_IDLE, empty ? "text-fg-faint" : CHIP_TONE_IDLE_TEXT.sky),
    );
  return (
    <span data-split className="inline-flex shrink-0 whitespace-nowrap">
      <button
        type="button"
        onClick={onClick}
        aria-pressed={active}
        title={`${active ? "Hide" : "Show"} ${noun} along with the other PRs`}
        className={cn(half(active, !onlyActive && count === 0), "rounded-l-md px-3")}
      >
        {label} ({onlyActive ? onlyCount : count})
      </button>
      <button
        type="button"
        onClick={onOnly}
        aria-pressed={onlyActive}
        title={
          onlyActive
            ? `Showing only ${noun} (${onlyCount}) — click to show the other PRs again`
            : `Show only ${noun} (${onlyCount})`
        }
        className={cn(half(onlyActive, !onlyActive && onlyCount === 0), "-ml-px rounded-r-md px-2")}
      >
        only
      </button>
    </span>
  );
}

const HOST_DOT: Record<HostHealth, string> = {
  ok: "bg-emerald-500",
  limited: "bg-amber-500",
  error: "bg-red-500",
  unknown: "bg-fg-faint",
};

const HOST_HEALTH_TEXT: Record<HostHealth, string> = {
  ok: "Live",
  limited: "Rate-limited or low on GraphQL budget",
  error: "Last fetch failed",
  unknown: "Not fetched yet",
};

/**
 * A host's status pill: its label and a dot coloured by `hostHealth`. With
 * `onClick` it is also that host's filter toggle and lights up like a chip while
 * on; without it (a single host) it only reports status.
 */
function HostPill({
  label,
  rateLimit,
  error,
  beat,
  active,
  onClick,
}: {
  label: string;
  rateLimit: RateLimitInfo | undefined;
  error: HostError | undefined;
  beat: number;
  active: boolean;
  onClick: (() => void) | undefined;
}) {
  const health = hostHealth(rateLimit, error);
  const title = [
    `${label}: ${HOST_HEALTH_TEXT[health]}`,
    rateLimit?.fetchedAt && `Updated ${relativeTime(rateLimit.fetchedAt)}`,
    // No budget line for a host that reported none — "0 points" would be false.
    rateLimit &&
      hasBudgetReading(rateLimit) &&
      `GraphQL budget left this hour: ${rateLimit.remaining}${rateLimit.limit ? ` of ${rateLimit.limit}` : ""} points, resets at ${rateLimit.resetAt ? new Date(rateLimit.resetAt).toLocaleTimeString() : "—"}`,
    onClick && (active ? "Click to show every host" : `Click to show only ${label}`),
  ]
    .filter(Boolean)
    .join("\n");
  const body = (
    <>
      {label}
      {/* One finite blink per incoming snapshot: `beat` remounts the dot, a
          monotonic counter rather than `fetchedAt`, which stalls. The
          live dot this replaced once carried Tailwind's `animate-pulse`, whose
          `infinite` keyframes kept the GPU helper at ~33% CPU permanently. */}
      <span key={beat} aria-hidden className={cn("live-beat inline-block h-2 w-2 rounded-full", HOST_DOT[health])} />
    </>
  );
  const shape = "inline-flex items-center gap-1.5 rounded-md border px-2 py-1";
  if (!onClick) {
    return (
      <span title={title} className={cn(shape, "border-transparent bg-elevated")}>
        {body}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-pressed={active}
      className={cn(shape, GLASS_BASE, active ? CHIP_TONE_ACTIVE.sky : cn(GLASS_IDLE, "text-fg-secondary"))}
    >
      {body}
    </button>
  );
}

/** The pill, fed with the PRs that ask for you (inside the Claude contexts). */
function NeedsYouOffscreen({
  listed,
  collapsed,
  onExpand,
}: {
  listed: ListedPr[];
  collapsed: ReadonlySet<string>;
  onExpand: (groupKeys: readonly string[]) => void;
}) {
  const waiting = useNeedsYouPrs(listed);
  return <NeedsYouPill waiting={waiting} collapsed={collapsed} onExpand={onExpand} />;
}

/** A collapsed group's count of PRs whose Claude session waits for you. */
function FoldedNeedsYou({ prs }: { prs: PullRequest[] }) {
  const listed = useMemo(() => prs.map((pr) => ({ pr, groupKeys: [] })), [prs]);
  const n = useNeedsYouPrs(listed).length;
  const badge = useRef<HTMLSpanElement>(null);
  usePulse(badge, n > 0, 1.2);
  if (n === 0) return null;
  return (
    <span
      ref={badge}
      className="inline-block rounded-full border border-fuchsia-500/50 bg-fuchsia-500/15 px-2 py-0.5 text-xs font-medium text-fuchsia-700 dark:text-fuchsia-300"
      title={`${n} PR(s) here need you — a Claude session waits for your answer`}
    >
      ✋ {n}
    </span>
  );
}

/** A zero-delay timer of the window: late only while its thread is busy (no tie to the frame rate). */
function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Resolves true once the app answers quickly enough to be clicked: three
 * checks in a row, half a second apart, in which a round trip to main and a
 * timer of the window both come back fast. False if `cancelled()` turns true;
 * after a minute it gives up waiting and resolves true anyway.
 */
async function waitUntilResponsive(cancelled: () => boolean): Promise<boolean> {
  const FAST_MS = 120;
  const deadline = performance.now() + 60_000;
  let fastInARow = 0;
  while (fastInARow < 3 && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    if (cancelled()) return false;
    const t0 = performance.now();
    await window.api.getStyleOffer().catch(() => false);
    const t1 = performance.now();
    await nextTick();
    const t2 = performance.now();
    fastInARow = t1 - t0 < FAST_MS && t2 - t1 < FAST_MS ? fastInARow + 1 : 0;
  }
  return !cancelled();
}
