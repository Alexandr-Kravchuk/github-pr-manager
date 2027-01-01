import { useEffect, useState } from "react";

const SHOWN_MS = 8000;

export interface ToastContent {
  /** Grows with each toast, so the same words shown again start over. */
  n: number;
  text: string;
  undo?: () => void;
}

/**
 * What a click or a key just did, bottom left — the one corner nothing else
 * floats in — with Undo while the action has one. It goes by itself, but not
 * while the pointer or the focus is on it.
 */
export function ActionToast({ toast, onClose }: { toast: ToastContent; onClose: () => void }) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (held) return;
    const timer = window.setTimeout(onClose, toast.undo ? SHOWN_MS : 2000);
    return () => window.clearTimeout(timer);
  }, [toast, held, onClose]);
  return (
    <div
      role="status"
      data-toast
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      className="fixed bottom-4 left-4 z-30 flex max-w-[min(28rem,calc(100vw-2rem))] items-center gap-3 rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-fg-secondary shadow-lg"
    >
      <span className="min-w-0 truncate">{toast.text}</span>
      {toast.undo && (
        <button
          type="button"
          onClick={() => {
            toast.undo?.();
            onClose();
          }}
          className="shrink-0 rounded-md px-2 py-0.5 font-medium text-sky-700 hover:bg-elevated dark:text-sky-300"
        >
          Undo
        </button>
      )}
    </div>
  );
}
