import { createContext, useContext, useEffect, type RefObject } from 'react';

/**
 * Whether a request card takes focus as it appears. False on a surface listing several sessions' cards,
 * where a new one would take the keyboard from the card being answered and scroll it out of view.
 */
export const RequestFocusContext = createContext(true);

/**
 * Focuses a request card as it mounts: without focus its keys have nowhere to land, but a card that
 * arrives while the user is mid-sentence in the composer must not take the rest of that sentence.
 */
export function useRequestFocus(card: RefObject<HTMLElement | null>): void {
  const takesFocus = useContext(RequestFocusContext);
  useEffect(() => {
    if (!takesFocus) return;
    const focused = document.activeElement;
    const typing =
      (focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement) && focused.value.length > 0;
    if (!typing) card.current?.focus();
  }, [card, takesFocus]);
}
