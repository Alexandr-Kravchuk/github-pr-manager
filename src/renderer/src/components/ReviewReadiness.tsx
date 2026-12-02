import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { PullRequest, ReadinessState, ReviewReadiness } from "../../../shared/types";
import { useAnchoredMenu } from "./anchored-menu";

const labels: Record<ReadinessState, string> = {
  completed: "Completed",
  passed: "Passed",
  failed: "Failed",
  pending: "Pending",
  canceled: "Canceled",
  absent: "Absent",
  inaccessible: "Inaccessible",
  skipped: "Skipped",
  neutral: "Neutral",
};

type Target = Pick<PullRequest, "id" | "number" | "headOid" | "source">;

export function ReviewReadinessButton({ pr, compact = false }: { pr: Target; compact?: boolean }) {
  if (pr.source === "upsource") return null;
  return <ReadinessControl key={`${pr.id}:${pr.headOid}`} pr={pr} compact={compact} />;
}

function ReadinessControl({ pr, compact }: { pr: Target; compact: boolean }) {
  const menu = useAnchoredMenu(360);
  const { open, buttonRef, menuRef } = menu;
  useLayoutEffect(() => {
    const dialog = menuRef.current;
    const trigger = buttonRef.current;
    if (!open || !dialog || !trigger) return;
    dialog.focus({ preventScroll: true });
    return () => {
      const focused = document.activeElement;
      // An outside click may already have put focus on another control.
      if (trigger.isConnected && (focused === document.body || dialog.contains(focused))) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open, buttonRef, menuRef]);

  return (
    <>
      <button
        type="button"
        ref={menu.buttonRef}
        aria-label={`Review readiness for PR #${pr.number}`}
        aria-expanded={menu.open}
        aria-haspopup="dialog"
        title="Review readiness"
        onClick={(event) => { event.stopPropagation(); menu.toggle(); }}
        className="shrink-0 rounded-md px-1.5 py-0.5 text-xs text-fg-muted hover:bg-elevated hover:text-fg"
      >
        {compact ? "ⓘ" : "Review readiness"}
      </button>
      {menu.open && createPortal(
        <div
          ref={menu.menuRef}
          style={menu.style}
          role="dialog"
          aria-label={`Review readiness for PR #${pr.number}`}
          tabIndex={-1}
          onClick={(event) => event.stopPropagation()}
          className="z-50 rounded-lg border border-line bg-surface p-3 text-xs shadow-xl"
        >
          <ReadinessEvidence pr={pr} />
        </div>, document.body,
      )}
    </>
  );
}

function ReadinessEvidence({ pr }: { pr: Target }) {
  const [result, setResult] = useState<ReviewReadiness | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void window.api.getReviewReadiness(pr.id).then((data) => {
      if (!active) return;
      if (data.sha !== pr.headOid && data.sha !== null) setError("The PR head changed. Reopen readiness after refreshing the dashboard.");
      else setResult(data);
    }, () => { if (active) setError("Could not read readiness for this SHA."); });
    return () => { active = false; };
  }, [pr.id, pr.headOid]);

  return (
    <>
      <h3 className="text-sm font-semibold text-fg">Review readiness</h3>
      <p className="mt-1 text-fg-muted">Head <code className="break-all select-text">{pr.headOid ?? "unavailable"}</code></p>
      <div className="mt-2 space-y-2" aria-live="polite">
        {error && <p>Inaccessible. {error}</p>}
        {!error && !result && <p>Checking GitHub…</p>}
        {result && (
          <>
            <div>
              <p><strong>Copilot code review</strong> · {labels[result.copilot.state]}</p>
              {result.copilot.detail && <p className="text-fg-muted">{result.copilot.detail}</p>}
              {result.copilot.reviewUrl && (
                <button className="text-fg underline" onClick={() => void window.api.openExternal(result.copilot.reviewUrl!)}>Open Copilot review</button>
              )}
            </div>
            <div>
              <p><strong>CI</strong> · {labels[result.ci.state]}</p>
              {result.ci.detail && <p className="text-fg-muted">{result.ci.detail}</p>}
              {result.ci.checks.length > 0 && (
                <ul className="mt-1 space-y-0.5 text-fg-muted">
                  {result.ci.checks.map(({ name, state }, index) => <li key={`${name}:${index}`}>{name} · {labels[state]}</li>)}
                </ul>
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}
