import { listKeyAction, neighbourAt, type ListKeyAction } from "../../shared/list-nav";
import type { PullRequest } from "../../shared/types";

/**
 * The keyboard's walk over the PR list (`shared/list-nav.ts` decides the keys).
 * The selected PR is simply the focused one: every card, tile and row can take
 * the focus (`navProps`), so a move re-renders nothing, the order is the one on
 * screen — groups, folded groups and the table's sort included — and Tab goes
 * on to the PR's own buttons.
 */
const NAV = "data-nav-pr";

/** Put on the root of a card, tile or row. Not a Tab stop: its buttons are. */
export function navProps(pr: Pick<PullRequest, "id" | "title" | "number">) {
  return { [NAV]: pr.id, tabIndex: -1, "aria-label": `#${pr.number} ${pr.title}` } as const;
}

function items(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(`[${NAV}]`)];
}

/** The sticky header covers the top of the window, and the table's its box's. */
function reveal(el: HTMLElement): void {
  const box = el.closest<HTMLElement>(".table-scroll");
  const top = (box?.querySelector("thead") ?? document.querySelector("header"))?.getBoundingClientRect().bottom ?? 0;
  // The toast lies over the list's end: the PR selected after an ignore must not hide under it.
  const toast = document.querySelector("[data-toast]")?.getBoundingClientRect().top ?? Infinity;
  const bottom = Math.min(box ? box.getBoundingClientRect().top + box.clientHeight : window.innerHeight, toast);
  const r = el.getBoundingClientRect();
  const room = 12;
  const by = r.top < top + room ? r.top - top - room : r.bottom > bottom - room ? r.bottom - bottom + room : 0;
  if (by !== 0) (box ?? window).scrollBy({ top: by });
}

function select(el: HTMLElement | undefined): void {
  if (!el) return;
  el.focus({ preventScroll: true });
  reveal(el);
}

/** From the search box into the list. False: no PR on screen. */
export function selectFirstPr(): boolean {
  const first = items()[0];
  select(first);
  return first !== undefined;
}

/** The PR to go on with once this one leaves the list: the next, else the one before. */
function afterPr(all: HTMLElement[], at: number): string | null {
  return (all[at + 1] ?? all[at - 1])?.getAttribute(NAV) ?? null;
}

/** Selects a PR by id, unless the focus is still on one that is there. */
export function selectPrIfLost(id: string): void {
  if (document.activeElement && document.activeElement !== document.body) return;
  select(items().find((el) => el.getAttribute(NAV) === id));
}

/** Where J starts: the first PR you can see, not the top of a list scrolled past. */
function firstVisible(all: HTMLElement[]): HTMLElement | undefined {
  const top = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
  return all.find((el) => el.getBoundingClientRect().top >= top - 1) ?? all[0];
}

const TYPING = 'input, textarea, select, [contenteditable="true"], [role="combobox"], [role="separator"]';
const OPEN_LAYER = '[role="menu"], [role="listbox"], [aria-modal="true"]';

export interface NavActions {
  /** `id`: the PR; `next`: the one to select if this one leaves the list. */
  act(action: Extract<ListKeyAction, "open" | "copy" | "ignore">, id: string, next: string | null): void;
}

/** Handles one keypress on the window. */
export function handleListKey(event: KeyboardEvent, actions: NavActions): void {
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (event.defaultPrevented || event.isComposing || target?.closest(`${TYPING}, [role="dialog"]`)) return;
  if (document.querySelector(OPEN_LAYER)) return;
  const all = items();
  const own = target?.closest<HTMLElement>(`[${NAV}]`) ?? null;
  const at = own ? all.indexOf(own) : -1;
  const action = listKeyAction(event, { current: at >= 0, onControl: target !== own });
  if (!action) return;
  event.preventDefault();
  if (action === "next" || action === "prev") {
    select(at < 0 ? firstVisible(all) : all[at + (action === "next" ? 1 : -1)]);
  } else if (action === "leave") {
    target?.blur();
  } else if (action === "open" || action === "copy" || action === "ignore") {
    actions.act(action, all[at].getAttribute(NAV)!, afterPr(all, at));
  } else {
    const next = neighbourAt(all.map((el) => el.getBoundingClientRect()), at, action);
    if (next !== null) select(all[next]);
  }
}
