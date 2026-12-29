import { create } from 'zustand';
import { persist } from 'zustand/middleware';

type DismissedCalloutState = {
  dismissedBy: Record<string, true>;
  dismiss: (userId: string) => void;
};

/** Who put a callout away in this browser, under the localStorage key `name`. By user id, as in useExploreVisited. */
const createDismissedCallout = (name: string) =>
  create<DismissedCalloutState>()(
    persist(
      set => ({
        dismissedBy: {},
        dismiss: userId => set(state => ({ dismissedBy: { ...state.dismissedBy, [userId]: true } })),
      }),
      { name, partialize: state => ({ dismissedBy: state.dismissedBy }) }
    )
  );

/** "Explore is now open to everyone". */
export const useExploreAudienceCallout = createDismissedCallout('explore-audience-callout');

/** "Add your pages to Explore". */
export const useExploreAddPagesCallout = createDismissedCallout('explore-add-pages-callout');
