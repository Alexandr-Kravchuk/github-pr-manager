/**
 * The Refresh show's motion, as numbers: when each card falls away and when
 * each one takes shape again. Node-free, so the renderer imports it by value and
 * the rules are tested without a DOM.
 */

/** A card on screen, in window coordinates. */
export interface CardRect {
  top: number;
  left: number;
  height: number;
}

/** One card's move: `distance` is how far it travels, in px, always downwards. */
export interface CardMove {
  delay: number;
  duration: number;
  distance: number;
}

/** A free fall (`t = √(2d/g)`), so a longer way takes longer, as it should. */
const FALL_GRAVITY = 5200;
/** The way the bottom row leads and the rows above follow. */
const FALL_SPREAD_MS = 160;
/** Between two cards arriving; a full screen shares the budget instead. */
const ARRIVAL_STEP_MS = 75;
const ARRIVAL_BUDGET_MS = 700;

function fallTime(distance: number): number {
  return Math.sqrt((2 * Math.max(0, distance)) / FALL_GRAVITY) * 1000;
}

/** Cards fall out through the window's bottom edge, the lowest first. */
export function fallPlan(cards: readonly CardRect[], windowBottom: number): CardMove[] {
  const tops = cards.map((c) => c.top);
  const low = Math.max(...tops);
  const span = Math.max(1, low - Math.min(...tops));
  return cards.map((c) => {
    const distance = Math.max(0, windowBottom - c.top) + 24;
    // The column shifts the start a little, or a row would drop as one bar.
    const jitter = (Math.abs(Math.round(c.left * 7 + c.top * 3)) % 50);
    return { delay: ((low - c.top) / span) * FALL_SPREAD_MS + jitter, duration: fallTime(distance), distance };
  });
}

/**
 * When each card's turn to take shape comes, in ms: the lowest row first, each
 * row left to right. The answer keeps the order of `cards`.
 */
export function arrivalDelays(cards: readonly CardRect[]): number[] {
  const order = cards.map((_, i) => i).sort((a, b) => cards[b].top - cards[a].top || cards[a].left - cards[b].left);
  const step = Math.min(ARRIVAL_STEP_MS, ARRIVAL_BUDGET_MS / Math.max(1, cards.length));
  const delays: number[] = new Array(cards.length);
  order.forEach((index, turn) => {
    delays[index] = turn * step;
  });
  return delays;
}

/** When the last of these moves is over. */
export function planEnd(moves: readonly CardMove[]): number {
  return moves.reduce((end, m) => Math.max(end, m.delay + m.duration), 0);
}

/** The views, as `view-mode.ts` names them. */
export type ShowView = "roomy" | "cozy" | "compact" | "board";

export interface PlaceRect extends CardRect {
  width: number;
}

/**
 * Where a view's cards will roughly be, for the first load: there is no list to
 * read them off yet. `area` is the room for the list, down to the window's edge.
 */
export function placeholderRects(
  view: ShowView,
  area: { top: number; left: number; width: number; bottom: number },
): PlaceRect[] {
  const across = (each: number, max: number) => Math.max(1, Math.min(max, Math.round(area.width / each)));
  // `head` is what stands above the first row: a group's heading, the table's
  // head, the Board's summary.
  const { columns, height, gap, head, width } = {
    roomy: { columns: across(620, 5), height: 136, gap: 10, head: 44, width: area.width },
    compact: { columns: across(245, 10), height: 86, gap: 6, head: 44, width: area.width },
    cozy: { columns: 1, height: 37, gap: 0, head: 36, width: area.width },
    board: { columns: 1, height: 256, gap: 16, head: 170, width: Math.min(area.width, 896) },
  }[view];
  const left = area.left + (area.width - width) / 2;
  const each = (width - gap * (columns - 1)) / columns;
  const rects: PlaceRect[] = [];
  for (let top = area.top + head; top < area.bottom; top += height + gap) {
    for (let c = 0; c < columns; c++) rects.push({ top, left: left + c * (each + gap), width: each, height });
  }
  return rects;
}
