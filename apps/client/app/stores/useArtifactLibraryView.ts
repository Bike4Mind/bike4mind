import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type ArtifactLibraryView = 'list' | 'grid';

type ArtifactLibraryViewState = {
  view: ArtifactLibraryView;
  setView: (view: ArtifactLibraryView) => void;
};

/**
 * The /artifacts list/grid choice, per device. Its own key, so it never moves the Live Artifacts tab's
 * layout. Gallery until the user picks: persist only writes on a pick, so a stored value is a choice.
 */
export const useArtifactLibraryView = create<ArtifactLibraryViewState>()(
  persist(
    set => ({
      view: 'grid',
      setView: view => set({ view }),
    }),
    { name: 'artifact-library-view' }
  )
);
