import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { DEFAULT_TEXT_SIZE, isTextSize, type TextSize } from '@bike4mind/common';

type TextSizePreference = {
  size: TextSize;
  setSize: (size: TextSize) => void;
};

export const useTextSizePreference = create<TextSizePreference>()(
  persist(
    set => ({
      size: DEFAULT_TEXT_SIZE,
      setSize: size => set({ size }),
    }),
    {
      name: 'b4m.appearance.textSize',
      storage: createJSONStorage(() => localStorage),
      partialize: state => ({ size: state.size }),
      merge: (stored, current) => {
        const size = typeof stored === 'object' && stored !== null ? (stored as { size?: unknown }).size : undefined;
        return isTextSize(size) ? { ...current, size } : current;
      },
    }
  )
);

/**
 * Sets the root font size, which every rem-based theme size follows. Same mechanism as the web
 * client's applyTextSize (apps/client/app/utils/textSize.ts).
 */
export function applyTextSize(size: TextSize, root: HTMLElement = document.documentElement): void {
  root.style.fontSize = size === DEFAULT_TEXT_SIZE ? '' : `${size}%`;
}

/** Applies the saved size now and on every change. Returns the unsubscribe. */
export function syncTextSize(root: HTMLElement = document.documentElement): () => void {
  applyTextSize(useTextSizePreference.getState().size, root);
  return useTextSizePreference.subscribe(state => applyTextSize(state.size, root));
}
