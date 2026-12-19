import { Children, Fragment, isValidElement, useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../format";
import { useAnchoredMenu } from "./anchored-menu";

type Row = { kind: "option"; value: string; label: string; disabled: boolean } | { kind: "group"; label: string };

/** An option's children as plain text — they are strings and numbers, sometimes several. */
function textOf(node: ReactNode): string {
  return Children.toArray(node)
    .map((c) => (typeof c === "string" || typeof c === "number" ? String(c) : isValidElement<{ children?: ReactNode }>(c) ? textOf(c.props.children) : ""))
    .join("");
}

/** The `<option>` / `<optgroup>` children, flattened into the menu's rows. */
function rowsOf(children: ReactNode): Row[] {
  const rows: Row[] = [];
  for (const child of Children.toArray(children)) {
    if (!isValidElement<{ children?: ReactNode; value?: string; label?: string; disabled?: boolean }>(child)) continue;
    if (child.type === Fragment) rows.push(...rowsOf(child.props.children));
    else if (child.type === "optgroup") {
      rows.push({ kind: "group", label: child.props.label ?? "" }, ...rowsOf(child.props.children));
    } else if (child.type === "option") {
      const label = textOf(child.props.children);
      rows.push({ kind: "option", value: String(child.props.value ?? label), label, disabled: child.props.disabled === true });
    }
  }
  return rows;
}

const MIN_MENU_WIDTH_PX = 160;
/** A row carries a check mark and, in the rounder looks, side margins the button does not. */
const MENU_EXTRA_PX = 44;

/**
 * A dropdown that takes what a `<select>` takes — `value`, `onChange` (read
 * `e.target.value`), `<option>` and `<optgroup>` children — but draws its own
 * list. A native select's popup is the operating system's: on macOS a system
 * menu with a blue highlight that no stylesheet reaches, so it ignored every
 * look (Settings › Appearance › Style). The button is as wide as its widest
 * option, like a select, so picking another one does not move the row.
 */
export function Select({
  value,
  onChange,
  children,
  className,
  disabled,
  id,
  title,
  "aria-label": ariaLabel,
}: {
  value: string;
  onChange: (e: { target: { value: string } }) => void;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  id?: string;
  title?: string;
  "aria-label"?: string;
}) {
  const rows = rowsOf(children);
  const options = rows.filter((r): r is Extract<Row, { kind: "option" }> => r.kind === "option");
  const selected = options.find((o) => o.value === value) ?? options[0];
  const [width, setWidth] = useState(MIN_MENU_WIDTH_PX);
  const [active, setActive] = useState(-1);
  const menu = useAnchoredMenu(width);
  const listId = useId();

  const openMenu = () => {
    const rect = menu.buttonRef.current?.getBoundingClientRect();
    if (rect) setWidth(Math.max(MIN_MENU_WIDTH_PX, Math.ceil(rect.width) + MENU_EXTRA_PX));
    setActive(options.findIndex((o) => o.value === selected?.value));
    menu.toggle();
  };
  const pick = (v: string) => {
    menu.close();
    if (v !== value) onChange({ target: { value: v } });
  };
  const move = (step: 1 | -1) => {
    if (options.length === 0) return;
    let next = active;
    for (let i = 0; i < options.length; i++) {
      next = (next + step + options.length) % options.length;
      if (!options[next].disabled) break;
    }
    setActive(next);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!menu.open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        openMenu();
      }
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      move(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const o = options[active];
      if (o && !o.disabled) pick(o.value);
    } else if (e.key === "Escape") {
      // Only the list closes: without this the dialog the dropdown sits in
      // (its own Escape listener is on the document) would close with it.
      e.stopPropagation();
      menu.close();
    } else if (e.key === "Tab") {
      menu.close();
    }
  };

  // Keep the keyboard's row in view in a list longer than the window.
  const { open, menuRef } = menu;
  useEffect(() => {
    if (open) menuRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [open, active, menuRef]);

  let optionIndex = -1;
  return (
    <>
      <button
        ref={menu.buttonRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={menu.open}
        aria-controls={menu.open ? listId : undefined}
        aria-activedescendant={menu.open && active >= 0 ? `${listId}-${active}` : undefined}
        aria-label={ariaLabel}
        title={title}
        disabled={disabled}
        onClick={openMenu}
        onKeyDown={onKeyDown}
        data-select
        className={cn("inline-flex items-center justify-between gap-1.5 text-left", className)}
      >
        <span className="grid min-w-0">
          {options.map((o, i) => (
            <span key={i} className={cn("col-start-1 row-start-1 truncate", o !== selected && "invisible")}>
              {o.label}
            </span>
          ))}
        </span>
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0 opacity-70">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {menu.open &&
        createPortal(
          <div
            ref={menu.menuRef}
            id={listId}
            role="listbox"
            aria-label={ariaLabel}
            style={menu.style}
            className="z-50 rounded-lg border border-line bg-surface py-1 text-sm shadow-xl"
          >
            {rows.map((r, i) => {
              if (r.kind === "group") {
                return (
                  <div key={i} role="presentation" className="px-3 pt-1.5 pb-0.5 text-xs font-semibold text-fg-subtle">
                    {r.label}
                  </div>
                );
              }
              optionIndex += 1;
              const index = optionIndex;
              const isSelected = r.value === selected?.value;
              return (
                <button
                  key={i}
                  id={`${listId}-${index}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  disabled={r.disabled}
                  data-active={index === active}
                  // The button keeps the focus, so the keyboard goes on working.
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => pick(r.value)}
                  title={r.label}
                  className={cn(
                    "flex w-full items-center gap-2 px-3 py-1.5 text-left disabled:text-fg-faint",
                    isSelected ? "font-medium text-fg" : "text-fg-secondary",
                    index === active && "bg-elevated",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{r.label}</span>
                  {isSelected && (
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0">
                      <path d="m5 12 5 5 9-10" />
                    </svg>
                  )}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}
