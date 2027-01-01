/**
 * Walking the PR list from the keyboard: what a key does, and which PR sits
 * next to another on screen. The DOM side is `renderer/src/pr-nav.ts`.
 *
 * Value-imported by the renderer: keep this module free of `node:` builtins
 * (a guard test asserts the compiled output stays clean).
 */

export type NavDirection = "up" | "down" | "left" | "right";
export type ListKeyAction = "next" | "prev" | NavDirection | "open" | "copy" | "ignore" | "leave";

/** The parts of a `KeyboardEvent` the decision reads. */
export interface ListKeyEvent {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
}

/**
 * The Latin letter a key stands for. On a Cyrillic layout the J key types "о",
 * so a non-Latin character falls back to the key's place on the keyboard; a
 * Latin one is taken as typed, which keeps Dvorak and AZERTY right.
 */
function letterOf(event: Pick<ListKeyEvent, "key" | "code">): string | null {
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase();
  const byPlace = /^Key([A-Z])$/.exec(event.code);
  return byPlace && event.key.length === 1 ? byPlace[1].toLowerCase() : null;
}

const ARROWS: Record<string, NavDirection> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

/**
 * What a bare key does on the list, or null. `current`: a PR is selected.
 * J / K also start the walk; the arrows need a selected PR, or they would take
 * the page's own scrolling away. `onControl`: the focus is on a button or link,
 * whose Enter is its own. Only moving repeats while a key is held.
 */
export function listKeyAction(event: ListKeyEvent, at: { current: boolean; onControl: boolean }): ListKeyAction | null {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  const letter = letterOf(event);
  if (letter === "j") return "next";
  if (letter === "k") return "prev";
  if (!at.current) return null;
  const arrow = ARROWS[event.key];
  if (arrow) return arrow;
  if (event.repeat) return null;
  if (event.key === "Escape") return "leave";
  if (event.key === "Enter") return at.onControl ? null : "open";
  if (letter === "c") return "copy";
  if (letter === "i") return "ignore";
  return null;
}

export interface NavRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * The PR next to `rects[from]` in a direction, as the eye sees the grid: left
 * and right stay in the row, up and down take the nearest row and, in it, the
 * PR closest to the same column — across groups and wide cards alike. Null at
 * the edge.
 */
export function neighbourAt(rects: readonly NavRect[], from: number, direction: NavDirection): number | null {
  const cur = rects[from];
  if (!cur) return null;
  const middle = (r: NavRect) => (r.left + r.right) / 2;
  const others = rects.map((rect, index) => ({ rect, index })).filter((o) => o.index !== from);
  if (direction === "left" || direction === "right") {
    const gap = (r: NavRect) => (direction === "right" ? r.left - cur.right : cur.left - r.right);
    const row = others.filter((o) => o.rect.top < cur.bottom && o.rect.bottom > cur.top && gap(o.rect) > -1);
    row.sort((a, b) => gap(a.rect) - gap(b.rect) || Math.abs(a.rect.top - cur.top) - Math.abs(b.rect.top - cur.top));
    return row[0]?.index ?? null;
  }
  const gap = (r: NavRect) => (direction === "down" ? r.top - cur.bottom : cur.top - r.bottom);
  const beyond = others.filter((o) => gap(o.rect) > -1).sort((a, b) => gap(a.rect) - gap(b.rect));
  const nearest = beyond[0];
  if (!nearest) return null;
  const row = beyond.filter((o) => o.rect.top < nearest.rect.bottom && o.rect.bottom > nearest.rect.top);
  row.sort((a, b) => Math.abs(middle(a.rect) - middle(cur)) - Math.abs(middle(b.rect) - middle(cur)));
  return row[0].index;
}
