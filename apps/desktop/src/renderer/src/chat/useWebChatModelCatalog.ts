import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatModelOption } from '@shared/chat';
import { hostChat } from '../host/hostChat';
import { FOCUS_RELOAD_MIN_MS, type ModelCatalogController } from './useChat';

/**
 * The picker's list while a chat synced with the web is open: what the server runs there (see
 * ModelCatalog.listWebChat). Nothing is read while `active` is false, so code sessions and local
 * chats never pay for it.
 *
 * No timer: it reads when the chat opens, when the account, environment or billing payer changes,
 * and when the window comes back into focus (at most once per FOCUS_RELOAD_MIN_MS). Main caches the
 * list briefly, so a focus read is usually answered without a round trip.
 */
export function useWebChatModelCatalog(active: boolean): ModelCatalogController {
  const [models, setModels] = useState<ChatModelOption[]>([]);
  const [loading, setLoading] = useState(active);
  const [error, setError] = useState<string | null>(null);
  const latestLoad = useRef(0);
  const lastLoadAt = useRef(0);

  const load = useCallback(
    async (force: boolean, quiet = false): Promise<void> => {
      if (!active) return;
      const mine = ++latestLoad.current;
      lastLoadAt.current = Date.now();
      if (!quiet) setLoading(true);
      try {
        const catalog = await hostChat.listWebChatModels(force);
        // A slower, older response must not overwrite a newer one.
        if (mine !== latestLoad.current) return;
        setModels(catalog.models);
        setError(catalog.error ?? null);
      } catch (err) {
        if (mine !== latestLoad.current) return;
        setError(err instanceof Error ? err.message : 'Could not load the model list.');
      } finally {
        if (mine === latestLoad.current) setLoading(false);
      }
    },
    [active]
  );

  useEffect(() => {
    if (!active) {
      // Drops any read still in flight, so a chat reopened later never shows its answer.
      latestLoad.current++;
      return;
    }
    void load(false);
    const onReturn = () => {
      if (document.hidden || Date.now() - lastLoadAt.current < FOCUS_RELOAD_MIN_MS) return;
      void load(false, true);
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [active, load]);

  useEffect(() => {
    if (!active) return;
    let lastKey: string | null = null;
    return window.b4m.auth.onStateChanged(state => {
      const key = `${state.status}:${state.environment.url}`;
      const first = lastKey === null;
      if (key === lastKey) return;
      lastKey = key;
      // The opening read above already covers the state this subscription starts in.
      if (!first) void load(true);
    });
  }, [active, load]);

  useEffect(() => {
    if (!active) return;
    // The payer is part of main's cache key, so a normal read already fetches the new org's list.
    return window.b4m.account.onSelectionChanged(() => void load(false));
  }, [active, load]);

  const reload = useCallback(() => load(true), [load]);

  return { models, loading, error, reload };
}
