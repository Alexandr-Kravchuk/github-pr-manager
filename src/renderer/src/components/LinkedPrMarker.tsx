import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { LinkedPrPlace } from "../../../shared/pr-group";
import { repoShortName } from "../../../shared/pr-table";
import { cn } from "../format";
import { locateLinkedPr, setLinkedHighlight } from "./linked-pr";

const PREVIEW_WIDTH_PX = 340;
/** Rough height of the preview, to flip it above the marker near the bottom edge. */
const PREVIEW_HEIGHT_PX = 160;

const PLACE_TEXT: Record<Exclude<LinkedPrPlace, "visible">, string> = {
  above: "↑ Above in the list — scroll up to see it",
  below: "↓ Below in the list — scroll down to see it",
  absent: "Not in the list now — a filter or a collapsed group hides it",
};

/** What a marker's preview shows of the PR it names — on the dashboard or not. */
export interface LinkedPrView {
  id: string;
  repo: string;
  number: number;
  title: string;
  isDraft: boolean;
  author: string | null;
  headRefName: string;
  /** Its state, when it is not simply open. */
  state?: "MERGED" | "CLOSED";
  /** Tailwind class of the preview's left stripe. */
  accent: string;
}

interface Props {
  target: LinkedPrView;
  /** In the snapshot: only then does "not in the list now" mean a filter hides it. */
  listed: boolean;
  /** The preview's last line, and the whole tooltip's text when the PR itself is on screen. */
  hint: string;
  title: string;
  ariaLabel: string;
  onOpen: () => void;
  className?: string;
  children: ReactNode;
}

/**
 * A link to another PR on a card: the umbrella's "on #N", a blocker's "clio#2235".
 * Hovering it outlines the PR it names; when that PR is not on screen — scrolled away, filtered out, in a
 * collapsed group — a preview of it hangs under the marker instead, since an
 * outline nobody can see says nothing. A click opens that PR.
 */
export function LinkedPrMarker({ target, listed, hint, title, ariaLabel, onOpen, className, children }: Props) {
  const ref = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<{ rect: DOMRect; place: Exclude<LinkedPrPlace, "visible"> } | null>(null);

  const show = () => {
    setLinkedHighlight(target.id, true);
    const place = locateLinkedPr(target.id);
    if (place !== "visible" && ref.current) setPreview({ rect: ref.current.getBoundingClientRect(), place });
  };
  const hide = () => {
    setLinkedHighlight(target.id, false);
    setPreview(null);
  };

  // A fixed preview would drift off its marker on scroll; an unmounted marker
  // must not leave the other card outlined.
  useEffect(() => {
    if (!preview) return;
    const close = () => setPreview(null);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [preview]);
  useEffect(() => () => setLinkedHighlight(target.id, false), [target.id]);

  const style = preview
    ? {
        position: "fixed" as const,
        left: Math.max(8, Math.min(preview.rect.left, window.innerWidth - PREVIEW_WIDTH_PX - 8)),
        width: PREVIEW_WIDTH_PX,
        ...(preview.rect.bottom + 6 + PREVIEW_HEIGHT_PX > window.innerHeight
          ? { bottom: window.innerHeight - preview.rect.top + 6 }
          : { top: preview.rect.bottom + 6 }),
      }
    : undefined;

  return (
    <>
      <button
        ref={ref}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onOpen();
        }}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        title={preview ? undefined : title}
        aria-label={ariaLabel}
        className={className}
      >
        {children}
      </button>
      {preview &&
        createPortal(
          <div
            style={style}
            role="tooltip"
            className="pointer-events-none z-50 rounded-lg border border-line-strong bg-elevated p-2 text-xs shadow-lg"
          >
            <div className="mb-1.5 text-fg-muted">{listed ? PLACE_TEXT[preview.place] : "Not on your dashboard"}</div>
            <div
              className={cn(
                "rounded-md border border-line border-l-[3px] bg-surface px-2 py-1.5",
                target.accent,
              )}
            >
              <div className="flex items-center gap-1 text-[11px] text-fg-subtle">
                <span className="truncate">{repoShortName(target.repo)}</span>
                <span className="font-semibold tabular-nums text-fg-secondary">#{target.number}</span>
                {target.state && (
                  <span className={cn("rounded px-1", target.state === "MERGED" ? "bg-violet-500/15 text-violet-700 dark:text-violet-300" : "bg-elevated text-fg-muted")}>
                    {target.state === "MERGED" ? "Merged" : "Closed"}
                  </span>
                )}
                {target.isDraft && <span className="rounded bg-elevated px-1 text-fg-muted">Draft</span>}
              </div>
              <div className="mt-0.5 line-clamp-2 text-sm font-medium text-fg">{target.title}</div>
              <div className="mt-0.5 text-[11px] text-fg-subtle">
                {target.author ?? "ghost"} · {target.headRefName}
              </div>
            </div>
            <div className="mt-1.5 text-fg-subtle">{hint}</div>
          </div>,
          document.body,
        )}
    </>
  );
}
