import type { BrowserWindowConstructorOptions, Input, TitleBarOverlayOptions } from "electron";

/**
 * macOS and Windows: no system title bar. It drew a grey strip with the app's
 * name above the dashboard's own header, which says the name again. The header
 * becomes the title bar instead, with the window's buttons on its first row —
 * the traffic lights on the left, Windows' own buttons on the right.
 *
 * `titleBarOverlay` is what gives the renderer `env(titlebar-area-*)`: the room
 * those buttons leave, right at any page zoom and missing in full screen, where
 * they hide. Linux keeps the system frame.
 */
export function titleBarOptions(platform: NodeJS.Platform, dark: boolean): BrowserWindowConstructorOptions {
  if (platform === "darwin") {
    return {
      titleBarStyle: "hidden",
      // Centred on the header's logo row: 0.5rem of padding plus half of 2.75rem.
      trafficLightPosition: { x: 18, y: 23 },
      titleBarOverlay: { height: TITLE_BAR_HEIGHT },
    };
  }
  if (platform === "win32") return { titleBarStyle: "hidden", titleBarOverlay: windowsOverlay(dark) };
  return {};
}

/** The header's logo row with the same padding under it as above. */
const TITLE_BAR_HEIGHT = 60;

/**
 * Windows' minimize / maximize / close. No fill of their own, so every look's
 * header shows through; the glyphs follow the theme, which the app may set
 * apart from Windows' — so `main.ts` sets them again when it changes.
 */
export function windowsOverlay(dark: boolean): TitleBarOverlayOptions {
  return { color: "#00000000", symbolColor: dark ? "#f4f4f5" : "#18181b", height: TITLE_BAR_HEIGHT };
}

/**
 * Tells a press of Alt alone from Alt used with something else. A window with
 * no system frame has no menu bar on Windows, so `main.ts` opens the
 * application menu itself on that press: "Restart PR Dashboard" is only there.
 * Alt+Tab ends in another window, so its release never comes here; `reset`
 * forgets it. AltGr arrives as Ctrl+Alt and is typing, not a menu key.
 */
export function createAltTap(): { onInput(input: Pick<Input, "type" | "key" | "control" | "shift" | "meta" | "isAutoRepeat">): boolean; reset(): void } {
  let armed = false;
  return {
    onInput(input) {
      if (input.type === "keyDown" || input.type === "rawKeyDown") {
        const plain = input.key === "Alt" && !input.control && !input.shift && !input.meta;
        armed = plain && (armed || !input.isAutoRepeat);
        return false;
      }
      if (input.type !== "keyUp") return false;
      const tapped = armed && input.key === "Alt";
      armed = false;
      return tapped;
    },
    reset() {
      armed = false;
    },
  };
}
