import { useEffect } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

type ExploreVisitedState = {
  visitedBy: Record<string, true>;
  markVisited: (userId: string) => void;
};

/**
 * Who has opened Explore on this device, so the sidenav's NEW chip shows only until a user's first
 * visit. Keyed by user id because one browser can hold several accounts.
 */
export const useExploreVisited = create<ExploreVisitedState>()(
  persist(
    set => ({
      visitedBy: {},
      markVisited: userId =>
        set(state => (state.visitedBy[userId] ? state : { visitedBy: { ...state.visitedBy, [userId]: true } })),
    }),
    { name: 'explore-visited', partialize: state => ({ visitedBy: state.visitedBy }) }
  )
);

/** True until the user is known, so a returning user never sees the chip flash on load. */
export function useHasVisitedExplore(userId: string | undefined): boolean {
  return useExploreVisited(state => !userId || !!state.visitedBy[userId]);
}

/** Records the visit once the user is known. Mounted by the /explore route. */
export function useMarkExploreVisited(userId: string | undefined): void {
  const markVisited = useExploreVisited(state => state.markVisited);
  useEffect(() => {
    if (userId) markVisited(userId);
  }, [userId, markVisited]);
}
