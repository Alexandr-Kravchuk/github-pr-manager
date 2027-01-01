import { app, Menu } from "electron";

import { DEFAULT_VIEW_MODE, VIEW_MODE_NAMES, VIEW_MODES, viewModeDigit, type ViewMode } from "../shared/view-mode";

/** What the menu drives in the app around it, injected by `main.ts`. */
export interface AppMenuDeps {
  /** Show the settings screen (the platform's "Preferences" gesture). */
  openSettings(): void;
  /** Force an immediate poll — the same action as the header's Refresh button. */
  refresh(): void;
  /** Focus the search box of the screen on view (the PR list's, or Settings'). */
  find(): void;
  /** Show the PRs in this display variant (the header's switch). */
  setViewMode(mode: ViewMode): void;
  /**
   * Quit and start again, leaving the PR agent's runs running — a Quit ends
   * them. Absent: no Restart item.
   */
  restart?(): void;
}

/** What `createMenuActions` needs from the app to build those two actions. */
export interface MenuActionDeps {
  /** Bring the dashboard window back to the foreground (from hidden/minimized). */
  focusWindow(): void;
  /** Push an event to the renderer over the preload bridge. */
  send(channel: string, payload?: unknown): void;
}

/**
 * The menu actions, as one testable unit.
 *
 * Both surface the window first. Close-to-tray makes hidden-but-alive the app's
 * normal idle state, and on macOS the app can be frontmost with no window on
 * screen — so a shortcut that only pushed an event to a hidden renderer would
 * look dead while still spending a GraphQL request. Refresh therefore shows the
 * window exactly like Settings does: the point of pressing it is to see the
 * result.
 */
export function createMenuActions(deps: MenuActionDeps): AppMenuDeps {
  return {
    openSettings: () => {
      deps.focusWindow();
      deps.send("menu:open-settings");
    },
    refresh: () => {
      deps.focusWindow();
      deps.send("menu:refresh");
    },
    find: () => {
      deps.focusWindow();
      deps.send("menu:find");
    },
    setViewMode: (mode) => {
      deps.focusWindow();
      deps.send("menu:view-mode", mode);
    },
  };
}

/** Extra knobs the template needs but that are not app actions. */
export interface AppMenuOptions {
  /** darwin / win32 / linux — decides where Settings and Quit live. */
  platform?: NodeJS.Platform;
  /**
   * Adds the reload / DevTools items. Replacing Electron's default menu also
   * removes its developer shortcuts, so they are put back for an unpackaged
   * run instead of being lost.
   */
  devItems?: boolean;
  /** The display variant ticked in View. The renderer owns it and reports each change (`markViewMode`). */
  viewMode?: ViewMode;
}

/** The View menu item of a display variant, by which its tick is moved. */
export function viewModeItemId(mode: ViewMode): string {
  return `view-mode-${mode}`;
}

/**
 * The application menu template.
 *
 * The menu is where the keyboard shortcuts live: a menu accelerator fires
 * regardless of which element has focus and, unlike a renderer `keydown`
 * handler, it also shows the user what the shortcut is. `CmdOrCtrl` resolves to
 * Command on macOS and Control elsewhere, so one template serves both.
 *
 * Everything beyond our own items is role-based on purpose. `setApplicationMenu`
 * **replaces** Electron's default menu, and on macOS that default is what makes
 * Cmd+C / Cmd+V / Cmd+A work inside text fields (the search box, the Jira token
 * field) as well as Cmd+Q / Cmd+H / Cmd+W — a hand-rolled two-item menu would
 * silently take all of that away.
 *
 * F5 is deliberately **not** here: a menu item carries exactly one accelerator,
 * and a hidden duplicate item's accelerator is not reliable across platforms.
 * The renderer handles F5 in a `keydown` listener instead (see `App.tsx`).
 */
export function buildAppMenuTemplate(
  deps: AppMenuDeps,
  options: AppMenuOptions = {},
): Electron.MenuItemConstructorOptions[] {
  const platform = options.platform ?? process.platform;
  const isMac = platform === "darwin";

  const settingsItem: Electron.MenuItemConstructorOptions = {
    label: isMac ? "Settings…" : "Settings",
    accelerator: "CmdOrCtrl+,",
    click: () => deps.openSettings(),
  };

  const refreshItem: Electron.MenuItemConstructorOptions = {
    label: "Refresh",
    // F5 does the same thing, handled in the renderer.
    accelerator: "CmdOrCtrl+R",
    click: () => deps.refresh(),
  };

  // CmdOrCtrl+F: Chromium has no find-in-page of its own here, so nothing is
  // shadowed; the renderer focuses whichever search box is on screen.
  const findItem: Electron.MenuItemConstructorOptions = {
    label: "Search",
    accelerator: "CmdOrCtrl+F",
    click: () => deps.find(),
  };

  // CmdOrCtrl+1…4, in the order of the header's switch.
  const viewMode = options.viewMode ?? DEFAULT_VIEW_MODE;
  const viewModeItems = VIEW_MODES.map(
    (mode): Electron.MenuItemConstructorOptions => ({
      id: viewModeItemId(mode),
      label: VIEW_MODE_NAMES[mode],
      type: "radio",
      checked: mode === viewMode,
      accelerator: `CmdOrCtrl+${viewModeDigit(mode)}`,
      click: () => deps.setViewMode(mode),
    }),
  );

  // Beside Quit: the one way to restart that keeps the agent's runs going.
  const restartItems: Electron.MenuItemConstructorOptions[] = deps.restart ? [{ label: `Restart ${app.name}`, click: () => deps.restart?.() }] : [];

  // `reload` would claim CmdOrCtrl+R and shadow Refresh, so only the explicit
  // force-reload is offered next to the DevTools toggle.
  const devItems: Electron.MenuItemConstructorOptions[] = options.devItems
    ? [{ type: "separator" }, { role: "forceReload" }, { role: "toggleDevTools" }]
    : [];

  const viewMenu: Electron.MenuItemConstructorOptions = {
    label: "View",
    submenu: [
      refreshItem,
      findItem,
      { type: "separator" },
      ...viewModeItems,
      ...devItems,
      { type: "separator" },
      { role: "resetZoom" },
      { role: "zoomIn" },
      { role: "zoomOut" },
      { type: "separator" },
      { role: "togglefullscreen" },
    ],
  };

  if (isMac) {
    return [
      {
        // macOS puts Preferences in the application menu, right under About.
        label: app.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          settingsItem,
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          ...restartItems,
          { role: "quit" },
        ],
      },
      { role: "editMenu" },
      viewMenu,
      {
        // Spelled out rather than `role: "windowMenu"`, which on macOS omits
        // Close: Electron's default menu keeps Cmd+W in the File menu, and this
        // app has no File menu on macOS. Without the item Cmd+W would silently
        // stop working — and with close-to-tray on, Cmd+W is how the window is
        // put away.
        label: "Window",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          { role: "close" },
          { type: "separator" },
          { role: "front" },
        ],
      },
    ];
  }

  return [
    {
      // Windows/Linux keep Settings in File, next to Quit.
      label: "File",
      submenu: [settingsItem, { type: "separator" }, ...restartItems, { role: "quit" }],
    },
    { role: "editMenu" },
    viewMenu,
    { role: "windowMenu" },
  ];
}

/** Builds and installs the application menu. */
export function installAppMenu(deps: AppMenuDeps, options: AppMenuOptions = {}): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildAppMenuTemplate(deps, options)));
}

/**
 * Ticks the display variant on view. Electron ticks a radio item on its own
 * click, but the mode also changes from the header's switch and the agent's
 * notifications, and the Settings screen ignores the shortcut — so the
 * renderer, which owns the mode, has the last word.
 */
export function markViewMode(mode: ViewMode): void {
  const item = Menu.getApplicationMenu()?.getMenuItemById(viewModeItemId(mode));
  if (item) item.checked = true;
}
