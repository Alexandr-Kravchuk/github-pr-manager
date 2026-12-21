import { memo, useEffect, useRef, useState } from "react";

// Coordinates follow the three loops of the garland.
const colors = ["#ffda32", "#52caff"];
const positions = [
  [45, 42], [52.2, 42.4], [58.8, 41.5], [64.7, 39.4], [70, 36],
  [38, 58], [44.1, 61.7], [50.2, 64.1], [56.6, 65.3], [63, 65.3], [69.5, 64.1], [76.2, 61.7], [83, 58],
  [29, 96], [36.4, 94.9], [43.6, 93.6], [50.4, 92.2], [56.8, 90.6], [63, 88.8], [68.8, 86.8], [74.4, 84.6], [79.6, 82.2], [84.4, 79.7], [89, 77],
];

const bulbs = positions.map(([x, y], i) => ({ x, y, color: colors[i % 2] }));
const all = bulbs.map((_, i) => i);
const patternKey = "prd:winter-tree-pattern";

// Only the glow changes. Each step lights one group, then fades to the
// same yellow-and-blue garland. Larger groups use a softer peak.
const patterns = [
  // Scattered twinkles, then a chase along the wire.
  { steps: all.map(i => [(i * 5) % all.length]), duration: 1300, gap: 1800, peak: 0.9 },
  { steps: all.map(i => [i]), duration: 520, gap: 50, peak: 0.85 },
  // Two lights travel from the ends toward the middle.
  { steps: all.slice(0, 12).map(i => [i, all.length - 1 - i]), duration: 760, gap: 100, peak: 0.75 },
  // A wave from the bottom bough to the top.
  { steps: [all.slice(13), all.slice(5, 13), all.slice(0, 5)], duration: 1050, gap: 160, peak: 0.5 },
  // Yellow and blue take turns.
  { steps: [all.filter(i => i % 2 === 0), all.filter(i => i % 2 === 1)], duration: 1500, gap: 250, peak: 0.45 },
  // Three staggered groups, then a slow pulse of the whole garland.
  { steps: [0, 1, 2].map(n => all.filter(i => i % 3 === n)), duration: 850, gap: 350, peak: 0.55 },
  { steps: [all], duration: 2700, gap: 900, peak: 0.35 },
];

function readPattern(): number {
  try {
    const index = Number(localStorage.getItem(patternKey));
    if (Number.isInteger(index) && index >= 0 && index < patterns.length) return index;
  } catch {
    // Storage may be disabled.
  }
  return 0;
}

const coatOfArms = new URL("../assets/ukraine.svg", import.meta.url).href;
const tiers = [[120, 1, 1], [91, 0.78, 0.78], [66, 0.55, 0.76]];

// Flakes fall in the tree's coordinate system, independent of dashboard zoom.
// The first wave breaks away from the three boughs, then fresh snow settles.
const flakes = Array.from({ length: 60 }, (_, i) => {
  const [base, width] = tiers[i % tiers.length];
  const loose = i < 24;
  const x = loose ? 60 + ((i * 37) % 87 - 43) * width : 9 + (i * 31) % 103;
  const y = loose ? base - 9 : 0;
  return { x, y, loose };
});

function shakeSnow(tree: HTMLButtonElement) {
  const caps = tree.querySelectorAll("[data-snow]");
  // A second click during snowfall must not stack another set of animations.
  if (caps[0].getAnimations().length) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    tree.animate([{ opacity: 0.65 }, { opacity: 1 }], { duration: 250 });
    return;
  }
  caps.forEach((cap, i) => {
    cap.animate([
      { opacity: 1 },
      { opacity: 0, offset: 0.055 },
      { opacity: 0, offset: 0.55 - i * 0.085 },
      { opacity: 1 },
    ], { duration: 3600 });
  });
  tree.querySelectorAll("[data-flake]").forEach((flake, i) => {
    const { y, loose } = flakes[i];
    const distance = 133 - y;
    const drift = (i % 2 ? 1 : -1) * (4 + i % 8);
    flake.animate([
      { opacity: loose ? 1 : 0, transform: "translate(0, 0)" },
      { opacity: 1, offset: 0.15 },
      { transform: `translate(${drift}px, ${distance / 2}px)`, offset: 0.5 },
      { opacity: 0.95, offset: 0.86 },
      { opacity: 0, transform: `translate(${-drift / 2}px, ${distance}px)` },
    ], {
      delay: loose ? i * 5 : 430 + (i * 127) % 1450,
      duration: loose ? 260 + Math.sqrt(distance) * 40 : 1350 + (i % 6) * 65,
      easing: loose ? "ease-in" : "linear",
    });
  });
}

export const WinterTree = memo(function WinterTree() {
  const [pattern, setPattern] = useState(readPattern);
  const lights = useRef<SVGGElement>(null);

  useEffect(() => {
    const glints = lights.current?.querySelectorAll("g");
    if (!glints?.length) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const { steps, duration, gap, peak } = patterns[pattern];
    let timer: number | undefined;
    let flashes: Animation[] = [];
    let step = 0;
    function stop() {
      window.clearTimeout(timer);
      for (const flash of flashes) flash.cancel();
      flashes = [];
    }
    const sync = () => {
      stop();
      if (document.hidden || !document.hasFocus() || reduced.matches) return;
      flashes = steps[step].map(i =>
        glints[i].animate([{ opacity: 0 }, { opacity: peak }, { opacity: 0 }], {
          duration,
          easing: "ease-in-out",
        }),
      );
      step = (step + 1) % steps.length;
      timer = window.setTimeout(sync, duration + gap);
    };
    sync();
    window.addEventListener("focus", sync);
    window.addEventListener("blur", stop);
    document.addEventListener("visibilitychange", sync);
    reduced.addEventListener("change", sync);
    return () => {
      stop();
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", stop);
      document.removeEventListener("visibilitychange", sync);
      reduced.removeEventListener("change", sync);
    };
  }, [pattern]);

  return (
    <button
      type="button"
      className="winter-tree"
      aria-label={`Change twinkle pattern and shake off snow. Pattern ${pattern + 1} of ${patterns.length}`}
      onClick={(event) => {
        const next = (pattern + 1) % patterns.length;
        setPattern(next);
        try {
          localStorage.setItem(patternKey, String(next));
        } catch {
          // Keep the new pattern for this session even if saving fails.
        }
        shakeSnow(event.currentTarget);
      }}
    >
      <svg aria-hidden="true" viewBox="0 -9 120 157">
        <defs>
          <linearGradient id="fir" x2="0.35" y2="1">
            <stop stopColor="#53b799" />
            <stop offset="0.65" stopColor="#217866" />
            <stop offset="1" stopColor="#104e49" />
          </linearGradient>
          {colors.map((color) => (
            <radialGradient key={color} id={`lamp-${color.slice(1)}`}>
              <stop stopColor={color} />
              <stop offset="1" stopColor={color} stopOpacity="0" />
            </radialGradient>
          ))}
        </defs>
        {/* A low snowbank, with grass just breaking through the crust. */}
        <ellipse cx="60" cy="135" rx="54" ry="6" fill="#466f77" opacity=".23" />
        <path fill="#bdd8df" d="M5 134Q17 126 36 129Q66 120 90 129Q106 128 115 135Q57 144 5 134Z" />
        <path fill="#f3fbff" d="M5 134Q17 126 36 129Q66 120 90 129Q106 128 115 135Q92 131 72 135T5 134Z" />
        <path fill="#58916b" d="M22 133l-7-10 8 7 1-12 2 11 7-6-6 10ZM92 134l-5-8 6 5 4-12-1 12 9-7-8 10Z" />
        <path fill="#88583d" d="M55 108h10l2 23H53Z" />
        <path fill="#543f36" d="M61 111h4l2 20h-6Z" />
        {/* Layered boughs and the snow caught at their tips. */}
        {tiers.map(([y, width, height]) => (
          <g key={y} transform={`translate(60 ${y}) scale(${width} ${height})`}>
            <path fill="url(#fir)" d="M0-70Q-10-44-31-31L-22-32Q-33-16-48-10Q-39-5-28-7L-32-2Q-13 1-6-4L-9 1Q7 6 23-3L31-1 27-7Q40-4 48-10Q33-17 22-32L31-31Q10-45 0-70Z" />
            <path fill="#123f40" opacity=".35" d="M0-65Q9-35 22-28L15-30Q26-15 43-10L26-9 30-3Q15-4 0-14L9-13Z" />
            <path data-snow fill="#d9f3f5" d="M-48-10Q-37-15-30-23Q-32-16-37-13L-24-14Q-31-6-48-10ZM17-12Q31-8 37-14L48-10Q31-4 17-12ZM-9 1L-4-5Q3 0 12-4Q8 3-9 1Z" />
          </g>
        ))}
        <path d="M45 42Q60 44 70 36M38 58Q59 73 83 58M29 96Q67 91 89 77" stroke="#d7a552" strokeWidth="1.2" fill="none" />
        <image href={coatOfArms} x="50.9" y="-8" width="18.2" height="28" />
        {bulbs.map(({ x, y, color }) => <circle key={`${x}-${y}`} cx={x} cy={y} r="2.35" fill={color} />)}
        <g ref={lights}>
          {bulbs.map(({ x, y, color }) => (
            <g key={`${x}-${y}`} opacity="0" transform={`translate(${x} ${y})`}>
              <circle r="10" fill={`url(#lamp-${color.slice(1)})`} />
              <path fill={color} d="M0-6L1-1 5 0 1 1 0 6-1 1-5 0-1-1Z" />
            </g>
          ))}
        </g>
        <g pointerEvents="none" fill="#f1fbff" stroke="#90bad4" strokeWidth="0.35">
          {flakes.map(({ x, y, loose }, i) => (
            <circle key={i} data-flake cx={x} cy={y} r={loose ? 1.9 : 0.85 + (i % 4) * 0.3} opacity="0" />
          ))}
        </g>
      </svg>
    </button>
  );
});
