import { useCallback, useEffect, useRef, useState } from 'react';
import type { BobApi, BobCustomPanel, BobCustomReader } from '@shared/bob';

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface BobLists {
  /** Null while the selected account's list is loading. */
  panels: BobCustomPanel[] | null;
  readers: BobCustomReader[] | null;
  error: string | null;
  reload(): void;
  updatePanels(update: (panels: BobCustomPanel[]) => BobCustomPanel[]): void;
  updateReaders(update: (readers: BobCustomReader[]) => BobCustomReader[]): void;
}

interface ListsState {
  key: string;
  panels: BobCustomPanel[] | null;
  readers: BobCustomReader[] | null;
  error: string | null;
}

/** The selected account's custom panels and readers, read again whenever the account changes. */
export function useBobLists(api: BobApi, payerKey: string | null): BobLists {
  const key = payerKey ?? '';
  const [state, setState] = useState<ListsState>({ key: '', panels: null, readers: null, error: null });
  const [generation, setGeneration] = useState(0);
  const latest = useRef(api);
  latest.current = api;

  useEffect(() => {
    if (!payerKey) return;
    let live = true;
    const failed = (error: unknown) => ({ ok: false as const, kind: 'failed' as const, error: messageOf(error) });
    void Promise.all([latest.current.panels().catch(failed), latest.current.readers().catch(failed)]).then(
      ([panels, readers]) => {
        if (!live) return;
        setState({
          key,
          panels: panels.ok ? panels.panels : [],
          readers: readers.ok ? readers.readers : [],
          error: !panels.ok ? panels.error : !readers.ok ? readers.error : null,
        });
      }
    );
    return () => {
      live = false;
    };
  }, [key, payerKey, generation]);

  const reload = useCallback(() => setGeneration(value => value + 1), []);
  const updatePanels = useCallback(
    (update: (panels: BobCustomPanel[]) => BobCustomPanel[]) =>
      setState(current => (current.key === key ? { ...current, panels: update(current.panels ?? []) } : current)),
    [key]
  );
  const updateReaders = useCallback(
    (update: (readers: BobCustomReader[]) => BobCustomReader[]) =>
      setState(current => (current.key === key ? { ...current, readers: update(current.readers ?? []) } : current)),
    [key]
  );

  const current = state.key === key;
  return {
    panels: current ? state.panels : null,
    readers: current ? state.readers : null,
    error: current ? state.error : null,
    reload,
    updatePanels,
    updateReaders,
  };
}
