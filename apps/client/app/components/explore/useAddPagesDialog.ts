import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useUser } from '@client/app/contexts/UserContext';
import { useExploreAddPagesCallout } from '@client/app/stores/useExploreAudienceCallout';

/**
 * Whether the picker is open, and where focus goes once it closes: back to the button that opened it, or,
 * since adding pages can take that button away, to one that is sure to stay.
 */
export function useAddPagesDialog() {
  const userId = useUser(state => state.currentUser?.id);
  const dismissCallout = useExploreAddPagesCallout(state => state.dismiss);
  const [isOpen, setIsOpen] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const focusRef = useRef<HTMLElement | null>(null);

  const open = useCallback((event: MouseEvent<HTMLElement>) => {
    focusRef.current = event.currentTarget;
    setIsOpen(true);
  }, []);
  const close = useCallback(() => setIsOpen(false), []);
  const added = useCallback(
    (remaining: number) => {
      // They have seen what the callout offers; the header button stays for the rest.
      if (userId) dismissCallout(String(userId));
      focusRef.current = remaining > 0 ? addButtonRef.current : headingRef.current;
      setIsOpen(false);
    },
    [userId, dismissCallout]
  );

  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !isOpen) {
      (focusRef.current?.isConnected ? focusRef.current : headingRef.current)?.focus();
    }
    wasOpen.current = isOpen;
  }, [isOpen]);

  return { isOpen, open, close, added, headingRef, addButtonRef };
}
