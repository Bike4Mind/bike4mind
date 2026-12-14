import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type ArtifactLibraryView = 'list' | 'grid';

type ArtifactLibraryViewState = {
  view: ArtifactLibraryView;
  setView: (view: ArtifactLibraryView) => void;
};

/** The /artifacts list/grid choice. Its own key, so it never moves the Live Artifacts tab's layout. */
export const useArtifactLibraryView = create<ArtifactLibraryViewState>()(
  persist(
    set => ({
      view: 'list',
      setView: view => set({ view }),
    }),
    { name: 'artifact-library-view' }
  )
);
