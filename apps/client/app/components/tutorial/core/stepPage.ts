import type { TutorialStep } from '@bike4mind/common';

export type StepPage = '/projects' | '/profile';

/** Where a step shows: a page, and the search the page needs to render the step's anchor. */
export interface StepDestination {
  to: StepPage;
  search?: { tab: string };
}

// The value ProfileTab.Settings carries in routes/profile/index.tsx; the Settings tab is where the import button renders.
const PROFILE_SETTINGS_TAB = 'settings';

/**
 * Where each off-notebook anchor renders; an anchor not listed here is on the walk's notebook. Must stay in sync
 * with the core module step files in packages/server-utils/src/tutorials/modules/* and the pages that render these
 * testids.
 */
const DESTINATION_OF_ANCHOR: ReadonlyMap<string, StepDestination> = new Map([
  ['new-project-btn', { to: '/projects' }],
  ['project-tab-files', { to: '/projects' }],
  ['project-tab-notebooks', { to: '/projects' }],
  ['project-session-title-link', { to: '/projects' }],
  ['settings-tab', { to: '/profile' }],
  ['settings-import-history-btn', { to: '/profile', search: { tab: PROFILE_SETTINGS_TAB } }],
]);

/**
 * Where a step shows, or undefined for the walk's notebook. A step with no anchor (a dialog, a closing note)
 * shows where the nearest anchored step before it does.
 */
export function stepDestinationOf(steps: readonly TutorialStep[], stepId: string): StepDestination | undefined {
  let at = steps.findIndex(s => s.id === stepId);
  while (at > 0 && !steps[at].anchor) at--;
  const anchor = at < 0 ? undefined : steps[at].anchor;
  return anchor ? DESTINATION_OF_ANCHOR.get(anchor) : undefined;
}

/** The page itself or any page under it, such as one project under /projects. */
export const isUnderPage = (pathname: string, page: StepPage): boolean =>
  pathname === page || pathname.startsWith(`${page}/`);
