import { createContext } from "react";
import { prSignal, type PrSignal } from "../../../shared/pr-filter";
import { linkedPrPlace, type LinkedPrPlace } from "../../../shared/pr-group";
import type { PullRequest } from "../../../shared/types";
import type { LinkedPrView } from "./LinkedPrMarker";

const ACCENT: Record<PrSignal, string> = {
  blocked: "border-l-red-500",
  myReview: "border-l-violet-500",
  waiting: "border-l-line-strong",
  attention: "border-l-amber-500",
  approved: "border-l-emerald-500",
  idle: "border-l-line-strong",
};

/** A PR of the dashboard as a marker's preview shows it. */
export function viewOfPr(pr: PullRequest, trackComments: boolean): LinkedPrView {
  return {
    id: pr.id,
    repo: pr.repo,
    number: pr.number,
    title: pr.title,
    isDraft: pr.isDraft,
    author: pr.author?.login ?? null,
    headRefName: pr.headRefName,
    accent: ACCENT[prSignal(pr, { trackComments })],
  };
}

/**
 * The whole snapshot by lower-cased PR URL, for a card that names another PR
 * by reference (`BlockerLink`) — a filter may hide that one. Built in App.tsx.
 */
export const PrsByUrlContext = createContext<{
  prs: ReadonlyMap<string, PullRequest>;
  trackComments: boolean;
  onOpen: (pr: PullRequest) => void;
}>({ prs: new Map(), trackComments: true, onOpen: () => {} });

/**
 * Lights up the card or tile of another PR while the pointer is on a marker
 * that names it — the "on #N" umbrella of a hand-made stacked PR. A class
 * toggled on the element itself rather than React state: a hover must not
 * re-render every card of the list, and the PR it names may sit in another
 * group. Each card and tile root carries `data-pr-id` for this.
 */
const LINKED_CLASS = "pr-linked";

function elementsOf(prId: string): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(`[data-pr-id="${CSS.escape(prId)}"]`)];
}

export function setLinkedHighlight(prId: string, on: boolean): void {
  for (const el of elementsOf(prId)) el.classList.toggle(LINKED_CLASS, on);
}

/**
 * Where that PR is right now. The sticky header covers the top of the window,
 * so a card scrolled under it is not "visible" even though it is in the
 * viewport.
 */
export function locateLinkedPr(prId: string): LinkedPrPlace {
  const header = document.querySelector("header");
  const viewTop = header ? header.getBoundingClientRect().bottom : 0;
  return linkedPrPlace(
    elementsOf(prId).map((el) => el.getBoundingClientRect()),
    viewTop,
    window.innerHeight,
  );
}
