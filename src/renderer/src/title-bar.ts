/** The Window Controls Overlay API, which TypeScript's DOM types leave out. */
interface WindowControlsOverlay extends EventTarget {
  readonly visible: boolean;
  getTitlebarAreaRect(): DOMRect;
}

/**
 * Marks `<html data-titlebar>` while the page's header is the window's title
 * bar (macOS and Windows, not in full screen), with the side the window's
 * buttons are on; styles.css keys the drag region on it. The room for the
 * buttons needs no mark: it is `env(titlebar-area-*)`.
 * An attribute because Electron does not match the
 * `display-mode: window-controls-overlay` media query.
 */
export function watchTitleBar(): void {
  const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay })
    .windowControlsOverlay;
  if (!overlay) return;
  const sync = () => {
    const root = document.documentElement;
    if (overlay.visible) root.dataset.titlebar = overlay.getTitlebarAreaRect().x > 0 ? "left" : "right";
    else delete root.dataset.titlebar;
  };
  sync();
  overlay.addEventListener("geometrychange", sync);
}
