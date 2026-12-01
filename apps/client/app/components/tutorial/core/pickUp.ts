import type { TutorialStep } from '@bike4mind/common';

/** The walk this tab showed, kept across a reload so a page outside a notebook can pick it up again. */
export interface TabWalk {
  moduleId: string;
  sessionId: string;
}

const TAB_WALK_KEY = 'b4m-core-tutorial-walk';

export function readTabWalk(): TabWalk | null {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(TAB_WALK_KEY) ?? 'null');
    if (!parsed || typeof parsed !== 'object') return null;
    const { moduleId, sessionId } = parsed as Record<string, unknown>;
    return typeof moduleId === 'string' && typeof sessionId === 'string' ? { moduleId, sessionId } : null;
  } catch {
    return null;
  }
}

export function writeTabWalk(walk: TabWalk | null): void {
  try {
    if (walk) sessionStorage.setItem(TAB_WALK_KEY, JSON.stringify(walk));
    else sessionStorage.removeItem(TAB_WALK_KEY);
  } catch {
    // Storage can be off (private mode, quota); a reload outside a notebook then just does not pick the walk up.
  }
}

/** The new-notebook page and an open notebook, where the walk's card belongs only on the walk's own notebook. */
export const isNotebookPath = (pathname: string): boolean =>
  pathname === '/new' || /^\/notebooks\/[^/]+\/?$/.test(pathname);

/** Steps that only explain a screen, so a dialog step among them has nothing of its own to come back to. */
const POINT_TYPES: ReadonlySet<string> = new Set(['point', 'guided-point']);

/**
 * The step a picked-up walk shows for its saved position (the first step when none is saved yet). A point step with
 * no anchor points into a dialog the step before it opened, which a reload has closed, so the walk goes back to the
 * step that opens it. Never back onto a step with a recorded turn: that turn is already spent.
 */
export function pickUpStep(
  steps: readonly TutorialStep[],
  savedStepId: string | undefined
): { step: TutorialStep; earlier: boolean } | undefined {
  const saved = !savedStepId ? 0 : steps.findIndex(s => s.id === savedStepId);
  if (saved < 0 || !steps[saved]) return undefined;
  let at = saved;
  while (at > 0 && POINT_TYPES.has(steps[at].type) && !steps[at].anchor) at--;
  if (steps[at].turn !== undefined) at = saved;
  return { step: steps[at], earlier: at !== saved };
}
