import { create } from 'zustand';

interface NotebookSearchState {
  showPinnedOnly: boolean;
  setShowPinnedOnly: (showPinnedOnly: boolean) => void;
}

export const useNotebookSearch = create<NotebookSearchState>(set => ({
  showPinnedOnly: false,
  setShowPinnedOnly: showPinnedOnly => set({ showPinnedOnly }),
}));
