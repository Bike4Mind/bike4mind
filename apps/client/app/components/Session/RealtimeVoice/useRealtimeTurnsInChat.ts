import { useEffect } from 'react';
import { useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import type { IChatHistoryItem } from '@bike4mind/common';
import { onRealtimeTurnSaved } from './useRealtimeVoice';

type QuestPages = InfiniteData<{ data: IChatHistoryItem[]; hasMore: boolean }, unknown>;

/**
 * Puts a saved exchange into the notebook's cached messages: replaced in place once it exists,
 * otherwise added as the newest. A notebook not loaded yet is left alone; it fetches the row itself.
 */
export function putTurnInChat(queryClient: QueryClient, sessionId: string, quest: IChatHistoryItem): void {
  queryClient.setQueryData<QuestPages>(['quests', 'session', sessionId], current => {
    if (!current?.pages.length) return current;
    let found = false;
    const pages = current.pages.map(page => {
      if (!Array.isArray(page?.data) || !page.data.some(item => item.id === quest.id)) return page;
      found = true;
      return { ...page, data: page.data.map(item => (item.id === quest.id ? { ...item, ...quest } : item)) };
    });
    if (!found) pages[0] = { ...pages[0], data: [quest, ...pages[0].data] };
    return { ...current, pages };
  });
}

/**
 * Shows a realtime call's exchanges in the chat as they are saved. Deployed stages also push the
 * rows over the websocket; both paths write the same id, so the row is never doubled.
 */
export function useRealtimeTurnsInChat(): void {
  const queryClient = useQueryClient();
  useEffect(
    () => onRealtimeTurnSaved((sessionId, quest) => putTurnInChat(queryClient, sessionId, quest)),
    [queryClient]
  );
}
