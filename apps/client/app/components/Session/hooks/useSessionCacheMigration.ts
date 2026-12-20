import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ISessionDocument } from '@bike4mind/common';
import { useChatInput } from '@client/app/hooks/useChatInput';
import { useSmartToolMemory } from '@client/app/components/Session/hooks/smartToolMemory';
import { isSettledQuest } from '@client/app/utils/react-query';
import { useStreamingState } from '@client/app/hooks/useStreamingState';

type QuestPages = { pages: Array<{ data: Array<{ id: string; status?: string | null }> }> };

/**
 * Single source of truth for migrating React Query cache entries from the
 * client-generated optimistic session id (`tmpId`) to the real server-assigned
 * id (`realId`).
 *
 * When a message is sent from `/new`, `useSendMessage` seeds the cache under a
 * synthetic `tmpId` and navigates immediately (optimistic pre-navigation). Once
 * the backend creates the real session, the cached data must be moved to the
 * real id so the UI doesn't flash empty when the URL flips. Two paths can drive
 * that move:
 *   1. `session.created` WebSocket message (primary) - handled in SessionContainer.
 *   2. The send API response (fallback, when the WS was missed) - handled in useSendMessage.
 *
 * Both paths previously inlined character-identical cache shuffling. This hook
 * owns the cache-key movement plus the one piece of tmpId-scoped cleanup that
 * both paths would otherwise duplicate (the leftover empty draft); callers keep
 * their own navigation, Zustand, and setCurrentSession orchestration, which
 * legitimately differs between the two paths.
 *
 * The migration is idempotent in effect, so it is safe if both paths fire: a
 * second `migrateQuests` finds the tmp quest cache already gone and no-ops, a
 * second `migrateSession` simply re-writes `['sessions', realId]` with the same
 * server document and its `clearDraft(tmpId)` no-ops once the key is gone. (In
 * practice the callers also guard on the pending optimistic id, so the second
 * path is usually gated out before it calls in.)
 *
 * Cache keys owned here:
 *   - `['quests', 'session', id]` - paginated quest list for a session
 *   - `['sessions', id]`          - the session document
 *
 * Also clears the persisted `drafts[tmpId]` entry (useChatInput / localStorage)
 * in `migrateSession`, since that draft's lifecycle ends with the tmpId, and
 * re-pins a pending briefcase launch from tmpId to realId (useProgrammaticSubmit
 * holds launches while the current session is optimistic).
 */
export type UseSessionCacheMigrationReturn = {
  /**
   * Copy the paginated quest list from tmpId -> realId. No-op if no tmp data exists. The tmp entry
   * is removed unless `keepTmp`: a view still on the tmpId URL reads it until the navigation to
   * realId commits, and removing it first paints an empty notebook for that window - such a
   * caller removes it with `cleanupOptimistic` once navigated.
   */
  migrateQuests: (tmpId: string, realId: string, options?: { keepTmp?: boolean }) => void;
  /** Write the real session document under realId, drop the synthetic tmp cache entry, and clear the empty tmpId draft. */
  migrateSession: (tmpId: string, realId: string, realSession: ISessionDocument) => void;
  /** Remove all optimistic cache entries for a tmpId (used when the new session is rolled back). */
  cleanupOptimistic: (tmpId: string) => void;
};

export function useSessionCacheMigration(): UseSessionCacheMigrationReturn {
  const queryClient = useQueryClient();

  const migrateQuests = useCallback(
    (tmpId: string, realId: string, options?: { keepTmp?: boolean }) => {
      // Move quests cache so SessionMiddle doesn't flash empty when the URL updates.
      const tmpQuestsData = queryClient.getQueryData<QuestPages>(['quests', 'session', tmpId]);
      if (tmpQuestsData) {
        // Frames may already have finished a quest under the real id; the tmp copy of it is older.
        const finished = new Map(
          queryClient
            .getQueryData<QuestPages>(['quests', 'session', realId])
            ?.pages?.flatMap(page => page.data)
            .filter(isSettledQuest)
            .map(quest => [quest.id, quest] as const)
        );
        const merged: QuestPages = finished.size
          ? {
              ...tmpQuestsData,
              pages: tmpQuestsData.pages.map(page => ({
                ...page,
                data: page.data.map(quest => (!isSettledQuest(quest) && finished.get(quest.id)) || quest),
              })),
            }
          : tmpQuestsData;
        queryClient.setQueryData(['quests', 'session', realId], merged);
        // The tmp copy of a finished quest comes from the quest read, which omits creditsUsed, and a
        // finished quest gets no further frame, so the chip would wait for a reload. Refetch the list.
        // A running quest that is no longer the optimistic placeholder came from a read made after the real
        // session was marked streaming, so an entry that is not streaming means a dropped terminal frame
        // already ended the turn and nothing else will refetch.
        const questList = merged.pages.flatMap(page => page.data);
        const turnEnded =
          questList.some(isSettledQuest) ||
          (questList.some(quest => quest.status === 'running' && !('_optimistic' in quest && quest._optimistic)) &&
            useStreamingState.getState().getStreamingStatus(realId) !== 'streaming');
        if (turnEnded) {
          void queryClient.invalidateQueries({ queryKey: ['quests', 'session', realId], exact: true });
        }
        if (!options?.keepTmp) queryClient.removeQueries({ queryKey: ['quests', 'session', tmpId] });
      }
    },
    [queryClient]
  );

  const migrateSession = useCallback(
    (tmpId: string, realId: string, realSession: ISessionDocument) => {
      // Replace the synthetic session cache entry with real server data.
      queryClient.setQueryData(['sessions', realId], realSession);
      queryClient.removeQueries({ queryKey: ['sessions', tmpId] });
      // Drop the empty `optimistic-session-<uuid>: ''` draft the composer's
      // onChange left behind while currentSessionId was still the tmpId - it's
      // harmless cruft, but without this it accumulates in the persisted drafts
      // map. Cleared here (rather than at send) so both resolve paths - the
      // session.created WS message and the send-response fallback - cover it.
      const chatInput = useChatInput.getState();
      chatInput.clearDraft(tmpId);
      const launch = chatInput.programmaticLaunch;
      if (launch?.sessionId === tmpId) chatInput.setProgrammaticLaunch({ ...launch, sessionId: realId });
      useSmartToolMemory.getState().migrate(tmpId, realId);
    },
    [queryClient]
  );

  const cleanupOptimistic = useCallback(
    (tmpId: string) => {
      queryClient.removeQueries({ queryKey: ['sessions', tmpId] });
      queryClient.removeQueries({ queryKey: ['quests', 'session', tmpId] });
      useSmartToolMemory.getState().forget(tmpId);
    },
    [queryClient]
  );

  return { migrateQuests, migrateSession, cleanupOptimistic };
}
