import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExploreItem } from '@bike4mind/common';
import type { OpenQuickLook } from './ExploreCard';

/** Which page Quick look shows, by id so it survives list refetches, and the element to refocus on close. */
export function useQuickLook(items: ExploreItem[], onOpened: (item: ExploreItem) => void) {
  const [openId, setOpenId] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const index = openId === null ? -1 : items.findIndex(item => item.publicId === openId);

  const open = useCallback<OpenQuickLook>(
    opener => {
      const item = items.find(({ publicId }) => publicId === opener.dataset.exploreId);
      if (!item) return;
      openerRef.current = opener;
      setOpenId(item.publicId);
      onOpened(item);
    },
    [items, onOpened]
  );
  const close = useCallback(() => setOpenId(null), []);
  const step = useCallback((next: number) => setOpenId(items[next]?.publicId ?? null), [items]);

  // The open page left the list (Back changed the lens or tag): close for good, so it cannot reopen
  // by itself when the page comes back. Set during render, React's pattern for state that follows props.
  if (openId !== null && index < 0) setOpenId(null);

  useEffect(() => {
    if (openId !== null) return;
    if (openerRef.current?.isConnected) openerRef.current.focus();
    openerRef.current = null;
  }, [openId]);

  return { index: index < 0 ? null : index, open, close, step };
}
