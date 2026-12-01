import type { TutorialStep } from '@bike4mind/common';

export type StepPage = '/projects' | '/profile';

/**
 * The page each off-notebook anchor renders on; an anchor not listed here is on the walk's notebook. Must stay in
 * sync with the core module step files in packages/server-utils/src/tutorials/modules/* and the pages that render
 * these testids.
 */
const PAGE_OF_ANCHOR: ReadonlyMap<string, StepPage> = new Map([
  ['new-project-btn', '/projects'],
  ['project-tab-files', '/projects'],
  ['project-tab-notebooks', '/projects'],
  ['project-session-title-link', '/projects'],
  ['settings-tab', '/profile'],
  ['settings-import-history-btn', '/profile'],
]);

/**
 * The page a step shows on, or undefined for the walk's notebook. A step with no anchor (a dialog, a closing note)
 * shows where the nearest anchored step before it does.
 */
export function stepPageOf(steps: readonly TutorialStep[], stepId: string): StepPage | undefined {
  let at = steps.findIndex(s => s.id === stepId);
  while (at > 0 && !steps[at].anchor) at--;
  const anchor = at < 0 ? undefined : steps[at].anchor;
  return anchor ? PAGE_OF_ANCHOR.get(anchor) : undefined;
}

/** The page itself or any page under it, such as one project under /projects. */
export const isUnderPage = (pathname: string, page: StepPage): boolean =>
  pathname === page || pathname.startsWith(`${page}/`);
