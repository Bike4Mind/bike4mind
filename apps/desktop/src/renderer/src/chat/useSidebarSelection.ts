import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

const NONE: ReadonlySet<string> = new Set();

export interface SidebarSelection {
  selected: ReadonlySet<string>;
  has: (sessionId: string) => boolean;
  toggle: (sessionId: string) => void;
  /**
   * Selects the drawn rows between the anchor and `sessionId`. The anchor falls back to the open
   * row, then to `sessionId` itself, when it is no longer drawn. `additive` keeps what was selected.
   */
  extendTo: (sessionId: string, drawn: readonly string[], openId: string | null, additive: boolean) => void;
  setAll: (sessionIds: readonly string[]) => void;
  keepOnly: (sessionIds: readonly string[]) => void;
  clear: () => void;
}

/**
 * The sidebar's multi-selection. It is cleared on a mode switch and on sign-out, and loses ids no
 * longer in `knownIds` - every session the sidebar knows of, drawn or not, so a search that hides
 * a selected row keeps it selected.
 */
export function useSidebarSelection({
  mode,
  signedIn,
  knownIds,
}: {
  mode: string;
  signedIn: boolean | undefined;
  knownIds: ReadonlySet<string>;
}): SidebarSelection {
  const [selected, setSelected] = useState<ReadonlySet<string>>(NONE);
  const anchor = useRef<string | null>(null);

  const clear = useCallback(() => {
    anchor.current = null;
    setSelected(NONE);
  }, []);

  useEffect(clear, [mode, clear]);

  const wasSignedIn = useRef(signedIn);
  useEffect(() => {
    if (wasSignedIn.current && !signedIn) clear();
    wasSignedIn.current = signedIn;
  }, [signedIn, clear]);

  useEffect(() => {
    // The same Set back when nothing went, so this does not re-render on every list update.
    setSelected(current => {
      if (![...current].some(id => !knownIds.has(id))) return current;
      return new Set([...current].filter(id => knownIds.has(id)));
    });
  }, [knownIds]);

  const toggle = useCallback((sessionId: string) => {
    anchor.current = sessionId;
    setSelected(current => {
      const next = new Set(current);
      if (!next.delete(sessionId)) next.add(sessionId);
      return next;
    });
  }, []);

  const extendTo = useCallback(
    (sessionId: string, drawn: readonly string[], openId: string | null, additive: boolean) => {
      const to = drawn.indexOf(sessionId);
      if (to < 0) return;
      let from = anchor.current ? drawn.indexOf(anchor.current) : -1;
      if (from < 0 && openId) from = drawn.indexOf(openId);
      if (from < 0) from = to;
      anchor.current = drawn[from];
      const range = drawn.slice(Math.min(from, to), Math.max(from, to) + 1);
      setSelected(current => new Set(additive ? [...current, ...range] : range));
    },
    []
  );

  const setAll = useCallback((sessionIds: readonly string[]) => setSelected(new Set(sessionIds)), []);

  const keepOnly = useCallback(
    (sessionIds: readonly string[]) => setSelected(current => new Set(sessionIds.filter(id => current.has(id)))),
    []
  );

  return useMemo(
    () => ({ selected, has: (id: string) => selected.has(id), toggle, extendTo, setAll, keepOnly, clear }),
    [selected, toggle, extendTo, setAll, keepOnly, clear]
  );
}
