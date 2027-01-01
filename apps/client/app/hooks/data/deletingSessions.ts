import { create } from 'zustand';

// Long enough for a refetch already in flight to come back 404.
export const DELETED_ID_HOLD_MS = 30_000;

/** Notebooks this tab is deleting, so their 404 is not reported as lost access. */
export const useDeletingSessions = create<{ ids: ReadonlySet<string> }>(() => ({ ids: new Set<string>() }));

export const markDeleting = (sessionIds: string[]) =>
  useDeletingSessions.setState(({ ids }) => ({ ids: new Set([...ids, ...sessionIds]) }));

export const unmarkDeleting = (sessionIds: string[]) =>
  useDeletingSessions.setState(({ ids }) => ({ ids: new Set([...ids].filter(id => !sessionIds.includes(id))) }));

export const releaseDeletedLater = (sessionIds: string[]) =>
  setTimeout(() => unmarkDeleting(sessionIds), DELETED_ID_HOLD_MS);
