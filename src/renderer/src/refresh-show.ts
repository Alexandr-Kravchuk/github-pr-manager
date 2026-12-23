// What Refresh looks like: the cards (tiles, rows) fall out of the window, the
// information streams off GitHub's mark for as long as the poll runs, and then
// the stream settles into the new cards, one by one from the bottom up.
//
// The first load plays it too (`startLoadingShow`), from the stream on: nothing
// is there to fall yet, so the dust settles where the cards will roughly be.
//
// It only ever hides the list; the cards stay React's, in place. Every way
// out (the poll's end, a click, a hidden window, another view) goes through
// `end`, which leaves the list exactly as it was. Nothing runs outside a
// load, and `MAX_STREAM_MS` / `MAX_LOADING_MS` bound one (AGENTS.md, "No always-running
// animation in the renderer").
import { arrivalDelays, fallPlan, placeholderRects, planEnd, type ShowView } from "../../shared/refresh-show";
import { blankShape, createFlow, CROSSFADE_MS, shapeOf, type Flow, type Shape } from "./refresh-flow";

/** A poll can answer at once; a shorter look than this reads as a flicker. */
const MIN_STREAM_MS = 1300;
/** A slow poll must not keep the list away: the old cards come back meanwhile. */
const MAX_STREAM_MS = 12_000;
/** The first poll signs in, reads everything and takes 10–20 s; past this the plain "Loading…" is back. */
const MAX_LOADING_MS = 60_000;
/** A window opened again has its data at once, and needs no show. */
const LOADING_AFTER_MS = 200;
/** y = t²: a free fall. */
const GRAVITY = "cubic-bezier(0.33, 0, 0.67, 0.33)";
/** The page's bottom padding, which the list doesn't reach into. */
const PAGE_BOTTOM = 24;
/** What each view is made of: Roomy's cards, Compact's tiles, Cozy's rows, the Board's cards and rows. */
const PIECES = "[data-pr-id], tbody > tr";

export interface RefreshShow {
  /** The poll is over, with new data or not: bring the cards back. */
  finish(): void;
  /** Stop at once, with the list as it is. */
  cancel(): void;
}

function headerBottom(): number {
  return document.querySelector("header.sticky")?.getBoundingClientRect().bottom ?? 0;
}

function piecesOnScreen(list: HTMLElement): { el: HTMLElement; rect: DOMRect }[] {
  const top = headerBottom();
  return [...list.querySelectorAll<HTMLElement>(PIECES)]
    .filter((el) => !el.parentElement?.closest(PIECES))
    .map((el) => ({ el, rect: el.getBoundingClientRect() }))
    .filter(({ rect }) => rect.height > 0 && rect.bottom > top && rect.top < window.innerHeight);
}

/** Null when there is nothing to show it with: no card in sight, a hidden window, reduced motion. */
export function startRefreshShow(list: HTMLElement | null): RefreshShow | null {
  return list && piecesOnScreen(list).length > 0 ? startShow(list, null) : null;
}

/**
 * The first load, while there is no data: call `finish` once there is some.
 * Null in a hidden window or with reduced motion.
 */
export function startLoadingShow(list: HTMLElement | null, view: ShowView): RefreshShow | null {
  return list ? startShow(list, view) : null;
}

/** `loading` is the view the first load is for, or null for a refresh of what is there. */
function startShow(list: HTMLElement, loading: ShowView | null): RefreshShow | null {
  if (document.hidden || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  const pieces = loading ? [] : piecesOnScreen(list);
  const plan = fallPlan(pieces.map((c) => c.rect), window.innerHeight);
  // Read before anything moves: the dust settles where these were. Bottom up.
  const left = pieces.map(({ el, rect }) => shapeOf(el, rect));

  // The list becomes a box down to the window's edge, for the cards to be
  // clipped by: past the page's end they would grow it and its scrollbar.
  list.dataset.refreshShow = "";
  list.style.minHeight = `${Math.max(0, window.innerHeight - PAGE_BOTTOM - list.getBoundingClientRect().top)}px`;
  // Cozy scrolls in a box of its own; one that has nothing to scroll must not
  // get a scrollbar from its falling rows.
  const scroller = list.querySelector<HTMLElement>(".table-scroll");
  if (scroller && scroller.scrollHeight <= scroller.clientHeight) scroller.style.overflowY = "hidden";

  let over = false;
  let flow: Flow | null = null;
  let stage: HTMLCanvasElement | null = null;
  let pollOver = false;
  let returning = false;
  let streamSince = Infinity;
  const animations: Animation[] = [];
  const timers = new Set<number>();
  const after = (ms: number, run: () => void) => {
    const id = window.setTimeout(() => {
      timers.delete(id);
      run();
    }, ms);
    timers.add(id);
  };

  function clearAnimations() {
    for (const a of animations.splice(0)) a.cancel();
  }

  function end() {
    if (over) return;
    over = true;
    for (const id of timers) window.clearTimeout(id);
    flow?.stop();
    stage?.remove();
    clearAnimations();
    delete list.dataset.refreshShow;
    list.style.minHeight = "";
    list.style.visibility = "";
    if (scroller) scroller.style.overflowY = "";
    document.removeEventListener("visibilitychange", onHide);
    document.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("resize", onResize);
  }

  /** Where the dust settles until the new cards are known, from the bottom up. */
  function waitingShapes(): Shape[] {
    const box = list.getBoundingClientRect();
    const shapes = loading
      ? placeholderRects(loading, { top: headerBottom(), left: box.left, width: box.width, bottom: window.innerHeight }).map(blankShape)
      : left;
    return shapes.sort((a, b) => b.y - a.y || a.x - b.x);
  }

  function openStage() {
    flow?.stop();
    stage?.remove();
    stage = document.createElement("canvas");
    stage.className = "refresh-stage";
    stage.setAttribute("aria-hidden", "true");
    const top = headerBottom();
    stage.style.top = `${top}px`;
    stage.style.height = `${window.innerHeight - top}px`;
    // Fixed: the scrollbar the new cards bring would squeeze what is drawn.
    stage.style.width = `${document.documentElement.clientWidth}px`;
    document.body.append(stage);
    flow = createFlow(stage, waitingShapes());
    flow.start();
  }

  // 3. The cards that are there now take shape, whatever the poll brought.
  function bringBack() {
    if (over || returning || !flow) return;
    returning = true;
    const back = piecesOnScreen(list);
    const ready = flow.deliver(back.map((c) => shapeOf(c.el, c.rect)), arrivalDelays(back.map((c) => c.rect)));
    const fadeIn = (el: HTMLElement, delay: number, duration: number) =>
      animations.push(el.animate([{ opacity: 0, offset: 0 }], { duration, delay, easing: "ease-out", fill: "backwards" }));
    back.forEach(({ el }, i) => fadeIn(el, ready[i], CROSSFADE_MS));
    // Around them: group headings, the table's head, the Board's frames.
    fadeIn(list, 180, 420);
    list.style.visibility = "";
    after(Math.max(600, ...ready) + CROSSFADE_MS + 120, end);
  }

  function maybeBringBack() {
    if (!pollOver || streamSince === Infinity) return;
    after(Math.max(0, streamSince + MIN_STREAM_MS - performance.now()), bringBack);
  }

  function onHide() {
    if (document.hidden) end();
  }
  // A window restored maximized is resized right after it opens: the first
  // load goes on at the new size, there being no list to give back.
  function onResize() {
    if (!loading || returning) end();
    else if (stage) openStage();
  }
  // A click on the empty stage is "enough": the list comes back right away.
  function onPointer(e: PointerEvent) {
    // On the first load there is nothing to give back, but on the Board: it
    // has the cards of its saved state before the first poll.
    if (loading && !returning && piecesOnScreen(list).length === 0) return;
    if (e.target instanceof Element && e.target.closest("button, a, input, header, [role]")) return;
    end();
  }
  document.addEventListener("visibilitychange", onHide);
  document.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("resize", onResize);

  // 1. Out through the bottom, turning very slightly on the way. In the grids
  // only the headings fade; a table and the Board have frames that go as well.
  const grid = list.querySelector("[data-pr-grid], [data-task-grid]") !== null;
  pieces.forEach(({ el }, i) => {
    const turn = grid ? (((i * 37) % 5) - 2) * 0.7 : 0;
    animations.push(
      el.animate([{ transform: "none" }, { transform: `translateY(${plan[i].distance}px) rotate(${turn}deg)` }], {
        duration: plan[i].duration, delay: plan[i].delay, easing: GRAVITY, fill: "forwards",
      }),
    );
  });
  for (const el of loading ? [] : grid ? list.querySelectorAll<HTMLElement>("section > div:first-child") : [list]) {
    animations.push(el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: grid ? 220 : 420, easing: "ease-in", fill: "forwards" }));
  }

  // 2. The stream, its mark gathering as the last cards leave.
  const fallen = loading ? LOADING_AFTER_MS : planEnd(plan);
  after(loading ? fallen : Math.max(0, fallen - 260), () => {
    openStage();
    streamSince = performance.now();
    maybeBringBack();
    if (loading) after(MAX_LOADING_MS, end);
    else after(MAX_STREAM_MS, bringBack);
  });
  after(fallen, () => {
    list.style.visibility = "hidden";
    clearAnimations();
  });

  return {
    finish() {
      if (pollOver || over) return;
      pollOver = true;
      // Before the first load's stream even began: the list simply shows.
      if (loading && !stage) end();
      else maybeBringBack();
    },
    cancel: end,
  };
}
