import { useEffect, useLayoutEffect, useRef } from 'react';
import type { z } from 'zod';
import type { IMessageDataToClient, StreamedChatCompletionAction } from '@bike4mind/common';
import { parseArtifactsWithFallback, type ParsedArtifact } from '@bike4mind/server-utils/app/utils/artifactParser';
import {
  findArtifactIdForIdentifier,
  getCachedArtifactId,
} from '@client/app/components/Session/artifacts/ArtifactIdResolver';
import type { WebsocketContextValue } from '@client/app/contexts/WebsocketContext';
import useSessionLayout, { setSessionLayout, type ArtifactData } from '@client/app/hooks/useSessionLayout';

/**
 * Types whose viewer renders the reply's source straight from the open tab, so a new version only
 * swaps the tab's `content`. React follows through its saved versions instead (see
 * useRefreshArtifactOnNewVersion); types whose card reshapes the source (code, charts) are left out.
 */
const FOLLOWED_TYPES: ReadonlySet<string> = new Set(['html', 'svg', 'mermaid']);

/**
 * The identifier in an id minted by generateCompleteArtifactId
 * (`artifact_{type}_{identifier}_{timestamp}_{index}`), or null for any other id. Parsed the same
 * way as findArtifactIdByIdSegment in artifactPersistence.
 */
function identifierInMintedId(type: string, id: string): string | null {
  const prefix = `artifact_${type}_`;
  if (!id.startsWith(prefix)) return null;
  return /^(.+)_\d+_\d+$/.exec(id.slice(prefix.length))?.[1] ?? null;
}

/** A reply can repeat an identifier; its last block is the newest version. */
const newestOf = (blocks: ParsedArtifact[]): ParsedArtifact | undefined =>
  [...blocks].sort((a, b) => b.startIndex - a.startIndex)[0];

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
  const shownRef = useRef({ sessionId, shownItemId });
  useLayoutEffect(() => {
    shownRef.current = { sessionId, shownItemId };
    return () => {
      shownRef.current = { sessionId: undefined, shownItemId: undefined };
    };
  }, [sessionId, shownItemId]);
  const handledQuestIdsRef = useRef(new Set<string>());

  useEffect(() => {
    if (!sessionId) return;

    let active = true;
    let externalSelectionRevision = 0;
    let isApplyingReply = false;
    let nextReplySequence = 0;
    let lastAppliedReplySequence = 0;
    // Selection can return to the same value after a manual choice and another send. Observe
    // each store transition, including batched ones, rather than comparing only the final pointer.
    const unsubscribeLayout = useSessionLayout.subscribe((next, previous) => {
      if (isApplyingReply) return;
      const viewerIsClosing =
        next.layout !== previous.layout &&
        (next.layout === 'hide' || next.layout === 'dockRight' || next.layout === 'dockBottom');
      if (
        next.artifactData !== previous.artifactData ||
        next.selectedArtifactId !== previous.selectedArtifactId ||
        viewerIsClosing
      ) {
        externalSelectionRevision += 1;
      }
    });
    const unsubscribeAction = subscribeToAction('streamed_chat_completion', async (msg: IMessageDataToClient) => {
      const shown = shownRef.current;
      if (!active || shown.sessionId !== sessionId || msg.action !== 'streamed_chat_completion') return;
      const { quest } = msg as z.infer<typeof StreamedChatCompletionAction>;
      if (!quest?.id || quest.sessionId !== sessionId || quest.status !== 'done') return;
      const questId = quest.id;
      if (handledQuestIdsRef.current.has(questId) || !quest.replies?.length) return;

      const { artifacts } = parseArtifactsWithFallback(quest.replies.join('\n'));
      if (artifacts.length === 0) return;
      const replySequence = ++nextReplySequence;
      // Claimed before the lookup below so a repeated frame does not race it; given back only when
      // no id could be resolved, so a later frame for this reply can decide.
      handledQuestIdsRef.current.add(questId);

      const before = useSessionLayout.getState();
      const shownId = shown.shownItemId;
      const tab = shownId ? before.recentArtifacts.find(a => a.id === shownId) : undefined;
      if (
        before.layout === 'hide' ||
        !shownId ||
        !tab ||
        !FOLLOWED_TYPES.has(tab.type) ||
        typeof tab.content !== 'object'
      ) {
        return;
      }

      const blocks = artifacts.filter(a => a.type === tab.type && a.identifier);
      // A recorded reply lands whole, before any card has looked its identifier up, so the cache
      // can be empty here; a tab opened from a chat card carries the identifier in its id.
      const shownIdentifier = identifierInMintedId(tab.type, shownId);
      let newest = newestOf(
        blocks.filter(
          a =>
            a.identifier === shownIdentifier || getCachedArtifactId(a.type, a.identifier ?? '', sessionId) === shownId
        )
      );

      if (!newest && shownIdentifier === null) {
        const lookupRevision = externalSelectionRevision;
        const unresolved = blocks.filter(a => !getCachedArtifactId(a.type, a.identifier ?? '', sessionId));
        if (unresolved.length === 0) return;
        const ids = await Promise.all(
          unresolved.map(a => findArtifactIdForIdentifier(a.type, a.identifier ?? '', sessionId))
        );
        if (!active || shownRef.current !== shown || externalSelectionRevision !== lookupRevision) return;
        if (ids.every(id => id === null)) {
          handledQuestIdsRef.current.delete(questId);
          return;
        }
        newest = newestOf(unresolved.filter((_, i) => ids[i] === shownId));
        // A viewer closed, switched or opened by hand during the lookup keeps what the user chose.
        const now = useSessionLayout.getState();
        if (now.layout === 'hide' || shownRef.current.shownItemId !== shownId) {
          return;
        }
      }
      if (!newest) return;

      const { layout, recentArtifacts } = useSessionLayout.getState();
      const shownTab = recentArtifacts.find(a => a.id === shownId);
      if (!shownTab || typeof shownTab.content !== 'object') return;
      if (replySequence < lastAppliedReplySequence) return;
      // Finished replies can share one pending lookup. Our own write is not a manual selection,
      // and a slower earlier reply must not replace a newer matching reply that already applied.
      isApplyingReply = true;
      try {
        setSessionLayout({
          layout,
          artifactData: {
            ...shownTab,
            content: { ...shownTab.content, title: newest.title, content: newest.content } as ArtifactData['content'],
          },
        });
        lastAppliedReplySequence = replySequence;
      } finally {
        isApplyingReply = false;
      }
    });
    return () => {
      active = false;
      unsubscribeLayout();
      unsubscribeAction();
    };
  }, [sessionId, subscribeToAction]);
}
