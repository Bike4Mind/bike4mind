import { create } from 'zustand';
import { persist } from 'zustand/middleware';

type ExploreAudienceCalloutState = {
  dismissedBy: Record<string, true>;
  dismiss: (userId: string) => void;
};

/** Who pressed "Not now" on Explore's audience callout in this browser. Keyed by user id, as in useExploreVisited. */
export const useExploreAudienceCallout = create<ExploreAudienceCalloutState>()(
  persist(
    set => ({
      dismissedBy: {},
      dismiss: userId => set(state => ({ dismissedBy: { ...state.dismissedBy, [userId]: true } })),
    }),
    { name: 'explore-audience-callout', partialize: state => ({ dismissedBy: state.dismissedBy }) }
  )
);
