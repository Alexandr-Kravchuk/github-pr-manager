import type { ReactNode } from "react";
import { basePrTitle } from "../../../shared/pr-group";
import type { PullRequest } from "../../../shared/types";
import { LinkedPrMarker } from "./LinkedPrMarker";
import { viewOfPr } from "./linked-pr";

interface Props {
  pr: PullRequest;
  base: PullRequest;
  trackComments: boolean;
  onOpen: (pr: PullRequest) => void;
  className?: string;
  children: ReactNode;
}

/** The "on #N" marker of a hand-made stacked PR: the PR under it, which merges first. */
export function BasePrMarker({ pr, base, trackComments, onOpen, className, children }: Props) {
  return (
    <LinkedPrMarker
      target={viewOfPr(base, trackComments)}
      listed
      hint={`Merge #${base.number} first · click to open it`}
      title={basePrTitle(pr, base)}
      ariaLabel={`Based on pull request ${base.number}`}
      onOpen={() => onOpen(base)}
      className={className}
    >
      {children}
    </LinkedPrMarker>
  );
}
