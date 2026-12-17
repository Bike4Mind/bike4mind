import { create } from 'zustand';
import { useId, useLayoutEffect } from 'react';

type HelpSuggestionSuppression = {
  activeTokens: ReadonlySet<string>;
  acquire(token: string): void;
  release(token: string): void;
};

/** Transient holders hide suggestions while staged forms need the bottom of the page. */
export const useHelpSuggestionSuppression = create<HelpSuggestionSuppression>(set => ({
  activeTokens: new Set<string>(),
  acquire: token =>
    set(state => {
      if (state.activeTokens.has(token)) return state;
      return { activeTokens: new Set([...state.activeTokens, token]) };
    }),
  release: token =>
    set(state => {
      if (!state.activeTokens.has(token)) return state;
      const activeTokens = new Set(state.activeTokens);
      activeTokens.delete(token);
      return { activeTokens };
    }),
}));

/** Hides the help suggestion banner while `active` and this component stay mounted. */
export function useSuppressHelpSuggestion(active: boolean): void {
  const token = useId();
  useLayoutEffect(() => {
    if (!active) return;
    const { acquire, release } = useHelpSuggestionSuppression.getState();
    acquire(token);
    return () => release(token);
  }, [active, token]);
}
