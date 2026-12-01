import { useEffect, useRef } from 'react';
import type { z } from 'zod';
import type { IMessageDataToClient, StreamedChatCompletionAction } from '@bike4mind/common';
import { parseArtifactsWithFallback } from '@bike4mind/server-utils/app/utils/artifactParser';
import { getCachedArtifactId } from '@client/app/components/Session/artifacts/ArtifactIdResolver';
import type { WebsocketContextValue } from '@client/app/contexts/WebsocketContext';
import useSessionLayout, { setSessionLayout, type ArtifactData } from '@client/app/hooks/useSessionLayout';

/**
 * Types whose viewer renders the reply's source straight from the open tab, so a new version only
 * swaps the tab's `content`. React follows through its saved versions instead (see
 * useRefreshArtifactOnNewVersion); types whose card reshapes the source (code, charts) are left out.
 */
const FOLLOWED_TYPES: ReadonlySet<string> = new Set(['html', 'svg', 'mermaid']);

/**
 * Moves the open viewer to the newest version of the artifact it shows when a reply in this
 * session finishes carrying one (same identifier, so its card resolves to the same id, see
 * ArtifactIdResolver). Nothing else does: sending clears `artifactData`, and the new reply's card
 * mounts with its finished content, which useSelectedArtifactContentSync ignores on purpose.
 *
 * Only a reply that finishes while the viewer is open moves it, and each reply once, so a version
 * the user opens by hand stays until a later reply arrives. Never opens a closed viewer.
 */
export function useOpenArtifactFollowsReplies({
  sessionId,
  shownItemId,
  subscribeToAction,
}: {
  sessionId: string | null | undefined;
  /** The tab the viewer shows now; the store does not hold it once a send clears `artifactData`. */
  shownItemId: string | undefined;
  subscribeToAction: WebsocketContextValue['subscribeToAction'];
}): void {
  const shownItemIdRef = useRef(shownItemId);
  useEffect(() => {
    shownItemIdRef.current = shownItemId;
  }, [shownItemId]);
  const handledQuestIdsRef = useRef(new Set<string>());

  useEffect(() => {
    if (!sessionId) return;

    return subscribeToAction('streamed_chat_completion', async (msg: IMessageDataToClient) => {
      if (msg.action !== 'streamed_chat_completion') return;
      const { quest } = msg as z.infer<typeof StreamedChatCompletionAction>;
      if (!quest?.id || quest.sessionId !== sessionId || quest.status !== 'done') return;
      if (handledQuestIdsRef.current.has(quest.id) || !quest.replies?.length) return;

      const { artifacts } = parseArtifactsWithFallback(quest.replies.join('\n'));
      if (artifacts.length === 0) return;
      handledQuestIdsRef.current.add(quest.id);

      const { layout, recentArtifacts } = useSessionLayout.getState();
      const shownId = shownItemIdRef.current;
      if (layout === 'hide' || !shownId) return;
      const tab = recentArtifacts.find(a => a.id === shownId);
      if (!tab || !FOLLOWED_TYPES.has(tab.type) || typeof tab.content !== 'object') return;

      // A reply can repeat an identifier; its last block is the newest version.
      const newest = artifacts
        .filter(a => a.type === tab.type && getCachedArtifactId(a.type, a.identifier ?? '', sessionId) === shownId)
        .sort((a, b) => b.startIndex - a.startIndex)[0];
      if (!newest) return;

      setSessionLayout({
        layout,
        artifactData: {
          ...tab,
          content: { ...tab.content, title: newest.title, content: newest.content } as ArtifactData['content'],
        },
      });
    });
  }, [sessionId, subscribeToAction]);
}
