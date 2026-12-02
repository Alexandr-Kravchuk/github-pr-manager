import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const MENU_GAP = 4;
const VIEWPORT_MARGIN = 8;

/**
 * Open/close state of a small menu hung under a button and portalled to
 * <body> at a fixed position so table cells cannot clip it. The menu opens
 * above the button if it needs more space and scrolls when space is limited.
 * Outside clicks, Escape, page scroll and resize dismiss it.
 */
export function useAnchoredMenu<B extends HTMLElement = HTMLButtonElement>(widthPx: number) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [opensAbove, setOpensAbove] = useState(false);
  const buttonRef = useRef<B>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setAnchor(null), []);
  const toggle = useCallback(
    () => setAnchor((prev) => (prev ? null : (buttonRef.current?.getBoundingClientRect() ?? null))),
    [],
  );

  const belowTop = anchor ? anchor.bottom + MENU_GAP : 0;
  const aboveBottom = anchor ? window.innerHeight - anchor.top + MENU_GAP : 0;
  const spaceBelow = Math.max(0, window.innerHeight - belowTop - VIEWPORT_MARGIN);
  const spaceAbove = Math.max(0, window.innerHeight - aboveBottom - VIEWPORT_MARGIN);
  const width = Math.min(widthPx, Math.max(0, window.innerWidth - 2 * VIEWPORT_MARGIN));

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!anchor || !menu) return;
    const measure = () => {
      const height = menu.scrollHeight + menu.offsetHeight - menu.clientHeight;
      setOpensAbove(height > spaceBelow && spaceAbove > spaceBelow);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [anchor, width, spaceAbove, spaceBelow]);

  useEffect(() => {
    if (!anchor) return;
    const onPointer = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) return;
      close();
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [anchor, close]);

  const style = anchor
    ? {
        position: "fixed" as const,
        top: opensAbove ? undefined : belowTop,
        bottom: opensAbove ? aboveBottom : undefined,
        left: Math.max(VIEWPORT_MARGIN, Math.min(anchor.left, window.innerWidth - width - VIEWPORT_MARGIN)),
        width,
        maxHeight: opensAbove ? spaceAbove : spaceBelow,
        overflowY: "auto" as const,
        overscrollBehavior: "contain" as const,
      }
    : undefined;

  return { open: anchor !== null, toggle, close, buttonRef, menuRef, style };
}
