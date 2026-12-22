// The middle of the Refresh show (refresh-show.ts): GitHub's mark as a field
// of fine dust. While the poll runs, the dust streams off it and settles into
// the shape of the cards that were there; once the data is here, all of it
// goes and becomes the new ones. A canvas, because it is some six thousand
// grains; it draws only between `start` and `stop`, and refresh-show.ts bounds
// how long that can be.

const GITHUB_MARK =
  "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z";

/** The mark's own dust, whatever its size on screen. */
const MARK_CELLS = 105;
/** Grains a second while the poll runs, and how long one keeps its place. */
const STREAM_RATE = 1500;
const REST_MS = 900;
const FADE_MS = 420;
/** The stream works on one card for this long, then goes on to the next. */
const CARD_TURN_MS = 230;
/** The dust and the card it became, one fading into the other. */
export const CROSSFADE_MS = 280;
const MAX_PER_CARD = 1000;

/** A stroke of a card's content — a line of text, an icon, an edge — in window coordinates. */
interface Ink {
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
}

/** What the dust turns into: one card, tile or row. */
export interface Shape {
  x: number;
  y: number;
  w: number;
  h: number;
  ink: Ink[];
}

type State = "home" | "queued" | "flying" | "resting" | "gone";

interface Grain {
  hx: number; // home, in the mark
  hy: number;
  size: number;
  color: string;
  state: State;
  /** When this state began, or for `queued` when it ends. */
  at: number;
  /** The flight: a cubic curve from `x0` to `x3`. */
  x0: number; y0: number;
  x1: number; y1: number;
  x2: number; y2: number;
  x3: number; y3: number;
  duration: number;
  ink: string;
  /** Where it was a frame ago: the streak it draws. */
  px: number;
  py: number;
  /** For the last flight: when its card is there and the dust can go. */
  leavesAt: number;
}

export interface Flow {
  start(): void;
  /** Sends all the dust into `shapes`, each from its `delays`; answers when each one may appear, in ms from now. */
  deliver(shapes: readonly Shape[], delays: readonly number[]): number[];
  stop(): void;
}

/** Reads what a card is drawn with, so the dust settles into its real lines. */
export function shapeOf(el: HTMLElement, rect: DOMRect): Shape {
  const ink: Ink[] = [];
  const root = getComputedStyle(document.documentElement);
  const edge = root.getPropertyValue("--fg-faint").trim() || "#888";
  const style = getComputedStyle(el);
  const accent = parseFloat(style.borderLeftWidth) >= 3 ? style.borderLeftColor : edge;
  const { left: x, top: y, width: w, height: h } = rect;
  ink.push({ x: x + 4, y, w: w - 8, h: 1, color: edge }, { x: x + 4, y: y + h - 1, w: w - 8, h: 1, color: edge });
  if (el.tagName !== "TR") {
    ink.push({ x, y: y + 4, w: accent === edge ? 1 : 3, h: h - 8, color: accent }, { x: x + w - 1, y: y + 4, w: 1, h: h - 8, color: edge });
  }
  const range = document.createRange();
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node && ink.length < 60; node = walker.nextNode()) {
    if (!node.nodeValue?.trim() || !node.parentElement) continue;
    range.selectNodeContents(node);
    const color = getComputedStyle(node.parentElement).color;
    for (const r of range.getClientRects()) {
      // A truncated title's text runs on past its card.
      const right = Math.min(r.right, rect.right - 6);
      // The band the letters fill, not the whole line box.
      if (right > r.left) ink.push({ x: r.left, y: r.top + r.height * 0.18, w: right - r.left, h: r.height * 0.64, color });
    }
  }
  for (const pic of el.querySelectorAll("img, svg")) {
    const r = pic.getBoundingClientRect();
    if (r.width > 0 && r.right <= rect.right) ink.push({ x: r.left, y: r.top, w: r.width, h: r.height, color: edge });
  }
  return { x, y, w, h, ink };
}

/** A card nobody has seen yet, on the first load: its edges and a few lines of text. */
export function blankShape({ left: x, top: y, width: w, height: h }: { left: number; top: number; width: number; height: number }): Shape {
  const root = getComputedStyle(document.documentElement);
  const edge = root.getPropertyValue("--fg-faint").trim() || "#888";
  const text = root.getPropertyValue("--fg-muted").trim() || "#888";
  const ink: Ink[] = [{ x: x + 4, y: y + h - 1, w: w - 8, h: 1, color: edge }];
  if (h < 50) {
    // A table's row: a word in each column.
    for (const [at, long] of [[0.03, 0.06], [0.13, 0.28], [0.47, 0.03], [0.6, 0.07], [0.9, 0.07]]) {
      ink.push({ x: x + w * at, y: y + h * 0.35, w: w * long, h: h * 0.28, color: text });
    }
    return { x, y, w, h, ink };
  }
  ink.push(
    { x: x + 4, y, w: w - 8, h: 1, color: edge },
    { x, y: y + 4, w: 3, h: h - 8, color: edge },
    { x: x + w - 1, y: y + 4, w: 1, h: h - 8, color: edge },
  );
  [0.3, 0.62, 0.44].forEach((long, i) => {
    ink.push({ x: x + 16, y: y + h * (0.16 + i * 0.24), w: (w - 32) * long, h: 8, color: text });
  });
  return { x, y, w, h, ink };
}

/** Picks points on a shape's ink, a longer stroke more often. */
function picker(shape: Shape): () => { x: number; y: number; color: string } {
  let sum = 0;
  // By length: text should be denser than an edge, which is long and thin.
  const upTo = shape.ink.map((i) => (sum += Math.max(i.w, i.h) * (Math.min(i.w, i.h) > 3 ? 2.4 : 0.6)));
  return () => {
    const at = Math.random() * sum;
    const i = shape.ink[Math.max(0, upTo.findIndex((u) => u >= at))];
    return { x: i.x + Math.random() * i.w, y: i.y + Math.random() * i.h, color: i.color };
  };
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** `waiting` are the cards that just left: where the dust settles until the new ones are known. */
export function createFlow(canvas: HTMLCanvasElement, waiting: readonly Shape[]): Flow {
  const box = canvas.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(box.width * dpr);
  canvas.height = Math.round(box.height * dpr);
  const g = canvas.getContext("2d");
  const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const fg = getComputedStyle(document.documentElement).getPropertyValue("--fg").trim() || "#888";
  const tints = [dark ? "#5fb98a" : "#2f8f5f", dark ? "#d0a45c" : "#b07a24", dark ? "#8f8fd8" : "#5d5dba"];

  const side = Math.max(130, Math.min(230, box.height * 0.42, box.width * 0.3));
  const cx = box.width / 2;
  const cy = Math.max(side / 2 + 24, box.height * 0.36);
  const grains = markGrains();
  const waitingPickers = waiting.map(picker);

  let frame = 0;
  let startedAt = 0;
  let last = 0;
  let owed = 0;
  let delivering = false;

  function markGrains(): Grain[] {
    const c = document.createElement("canvas");
    c.width = c.height = MARK_CELLS;
    const m = c.getContext("2d", { willReadFrequently: true });
    if (!m) return [];
    m.scale(MARK_CELLS / 16, MARK_CELLS / 16);
    m.fill(new Path2D(GITHUB_MARK));
    const px = m.getImageData(0, 0, MARK_CELLS, MARK_CELLS).data;
    const cell = side / MARK_CELLS;
    const out: Grain[] = [];
    for (let y = 0; y < MARK_CELLS; y++) {
      for (let x = 0; x < MARK_CELLS; x++) {
        if (px[(y * MARK_CELLS + x) * 4 + 3] < 128) continue;
        const hx = cx - side / 2 + (x + 0.5 + (Math.random() - 0.5) * 1.2) * cell;
        const hy = cy - side / 2 + (y + 0.5 + (Math.random() - 0.5) * 1.2) * cell;
        out.push({
          hx, hy,
          size: 0.6 + Math.random() ** 2 * 1.3,
          color: Math.random() < 0.09 ? tints[Math.floor(Math.random() * tints.length)] : fg,
          state: "home", at: Math.random() * 420,
          x0: hx, y0: hy, x1: hx, y1: hy, x2: hx, y2: hy, x3: hx, y3: hy,
          duration: 1, ink: fg, px: hx, py: hy, leavesAt: Infinity,
        });
      }
    }
    return out;
  }

  /**
   * Aims a grain at a point (window coordinates). Grains bound for one card
   * share the curve and differ by a little, which is what makes them a stream:
   * out from the mark, round to one side, and into the card.
   */
  function aim(p: Grain, to: { x: number; y: number; color: string }, shape: Shape, duration: number) {
    const x3 = to.x - box.left;
    const y3 = to.y - box.top;
    const mx = shape.x + shape.w / 2 - box.left - cx;
    const my = shape.y + shape.h / 2 - box.top - cy;
    const d = Math.hypot(mx, my) || 1;
    const bend = (mx < 0 ? -1 : 1) * d * 0.24;
    const nx = my / d;
    const ny = -mx / d;
    const stray = (Math.random() - 0.5) * 34;
    p.x0 = p.px;
    p.y0 = p.py;
    p.x1 = p.x0 + mx * 0.2 + nx * (bend + stray);
    p.y1 = p.y0 + my * 0.2 + ny * (bend + stray);
    p.x2 = x3 - mx * 0.32 + nx * (bend * 0.7 + stray);
    p.y2 = y3 - my * 0.32 + ny * (bend * 0.7 + stray);
    p.x3 = x3;
    p.y3 = y3;
    p.ink = to.color;
    p.duration = duration;
  }

  function stream(t: number, dt: number) {
    if (delivering || waiting.length === 0 || t < 420) return;
    owed += STREAM_RATE * dt * Math.min(1, (t - 420) / 500);
    // From the bottom up, like the cards themselves later on.
    const turn = Math.floor(t / CARD_TURN_MS);
    while (owed >= 1) {
      owed--;
      const p = grains[Math.floor(Math.random() * grains.length)];
      if (!p || p.state !== "home" || t - p.at < FADE_MS) continue;
      const i = (turn + (Math.random() < 0.35 ? 1 : 0)) % waiting.length;
      p.px = p.hx;
      p.py = p.hy;
      aim(p, waitingPickers[i](), waiting[i], 760 + Math.random() * 300);
      p.state = "flying";
      p.at = t;
    }
  }

  function drawAll(t: number) {
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, box.width, box.height);
    g.lineCap = "round";
    for (const p of grains) {
      if (p.state === "queued" && t >= p.at) p.state = "flying";
      if (p.state === "gone" || (p.state === "home" && t < p.at)) continue;

      if (p.state === "flying") {
        const u = Math.min(1, (t - p.at) / p.duration);
        const e = smooth(u);
        const r = 1 - e;
        const x = r * r * r * p.x0 + 3 * r * r * e * p.x1 + 3 * r * e * e * p.x2 + e * e * e * p.x3;
        const y = r * r * r * p.y0 + 3 * r * r * e * p.y1 + 3 * r * e * e * p.y2 + e * e * e * p.y3;
        // The information takes its own colour on the way.
        const color = u < 0.55 ? p.color : p.ink;
        g.globalAlpha = 0.8;
        g.strokeStyle = color;
        g.lineWidth = p.size * 0.85;
        g.beginPath();
        g.moveTo(p.px, p.py);
        g.lineTo(x + 0.01, y);
        g.stroke();
        p.px = x;
        p.py = y;
        if (u >= 1) {
          p.state = "resting";
          p.at = t;
        }
        continue;
      }

      let alpha: number;
      if (p.state === "resting") {
        const goes = delivering ? p.leavesAt : p.at + REST_MS;
        const fade = (t - goes) / (delivering ? CROSSFADE_MS : FADE_MS);
        if (fade >= 1) {
          if (delivering) {
            p.state = "gone";
          } else {
            // Read, and there is more where it came from.
            p.state = "home";
            p.at = t;
            p.px = p.hx;
            p.py = p.hy;
          }
          continue;
        }
        alpha = 0.85 * (1 - Math.max(0, fade));
        g.fillStyle = p.ink;
      } else {
        alpha = 0.72 * (p.state === "home" ? Math.min(1, (t - p.at) / FADE_MS) : 1);
        // What no card needed just fades where it is.
        if (p.leavesAt !== Infinity && p.state === "home") {
          alpha *= 1 - (t - p.leavesAt) / FADE_MS;
          if (t - p.leavesAt >= FADE_MS) p.state = "gone";
        }
        g.fillStyle = p.color;
      }
      g.globalAlpha = Math.max(0, Math.min(1, alpha));
      g.fillRect(p.px - p.size / 2, p.py - p.size / 2, p.size, p.size);
    }
  }

  function tick(now: number) {
    frame = requestAnimationFrame(tick);
    const t = now - startedAt;
    stream(t, Math.min(0.034, (now - last) / 1000));
    last = now;
    drawAll(t);
  }

  return {
    start() {
      startedAt = last = performance.now();
      frame = requestAnimationFrame(tick);
    },
    deliver(shapes, delays) {
      const t = performance.now() - startedAt;
      delivering = true;
      const pool: Grain[] = [];
      for (const p of grains) {
        // In the air for a card that is not coming any more: down, and out.
        if (p.state === "flying") p.leavesAt = t;
        else if (p.state !== "gone") pool.push(p);
        if (p.state === "home") p.at = Math.min(p.at, t);
      }
      // The mark dissolves from its lower edge up, as the cards fill from the bottom.
      pool.sort((a, b) => b.py - a.py + (Math.random() - 0.5) * side * 0.35);
      const order = shapes.map((_, i) => i).sort((a, b) => delays[a] - delays[b]);
      const weights = shapes.map((s) => Math.sqrt(s.w * s.h));
      const total = weights.reduce((a, b) => a + b, 0) || 1;
      const ready: number[] = new Array(shapes.length).fill(0);
      let next = 0;
      for (const i of order) {
        const shape = shapes[i];
        const pick = picker(shape);
        const way = Math.hypot(shape.x + shape.w / 2 - box.left - cx, shape.y + shape.h / 2 - box.top - cy);
        const flight = 430 + Math.min(260, way * 0.45);
        ready[i] = delays[i] + flight + 90;
        const share = Math.min(MAX_PER_CARD, Math.floor((pool.length * weights[i]) / total));
        for (let n = 0; n < share && next < pool.length; n++) {
          const p = pool[next++];
          aim(p, pick(), shape, flight + (Math.random() - 0.5) * 80);
          p.state = "queued";
          p.at = t + delays[i] + Math.random() * 130;
          p.leavesAt = t + ready[i] + 60;
        }
      }
      for (; next < pool.length; next++) pool[next].leavesAt = t + Math.random() * 300;
      return ready;
    },
    stop() {
      cancelAnimationFrame(frame);
    },
  };
}
