import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ExploreEvents, type ExploreSuggestionReview, type ExploreSuggestionSurface } from '@bike4mind/common';
import { useInvalidateArtifactLiveState } from '@client/app/components/artifacts/library/ArtifactManageAccessModal';
import { useUser } from '@client/app/contexts/UserContext';
import { useLogEvent } from '@client/app/hooks/data/analytics';
import { useInvalidateExplorePages } from '@client/app/hooks/data/explore';
import { useCountPublishedSuggestion } from '@client/app/hooks/data/exploreSuggestions';
import { usePublishShare } from '@client/app/hooks/usePublishShare';
import { useTeamOrg } from '@client/app/hooks/useTeamOrg';
import { buildArtifactPublishWiring } from '@client/app/utils/publishApi';
import { useQueryClient } from '@tanstack/react-query';
import { ExploreReviewDialog } from './ExploreReviewDialog';

export type ExploreReviewProps = {
  artifactId: string;
  title: string;
  surface: ExploreSuggestionSurface;
  onClose: () => void;
};

/** The review of one suggested artifact, and the full publish dialog it can hand over to. Mount it to open it. */
export function ExploreReview({ artifactId, title, surface, onClose }: ExploreReviewProps) {
  const { mutate: logEvent } = useLogEvent();
  const logged = useRef(false);
  useEffect(() => {
    if (logged.current) return;
    logged.current = true;
    logEvent({ type: ExploreEvents.EXPLORE_SUGGESTION_REVIEWED, metadata: { surface } });
  }, [logEvent, surface]);

  const userId = useUser(state => state.currentUser?.id);
  const teamOrg = useTeamOrg();
  const { publishAndShare, modal } = usePublishShare();
  const [moreOptions, setMoreOptions] = useState(false);

  const queryClient = useQueryClient();
  const invalidateLiveState = useInvalidateArtifactLiveState();
  const invalidateExplorePages = useInvalidateExplorePages();
  const countPublished = useCountPublishedSuggestion();
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['artifact', artifactId] });
    void invalidateLiveState(artifactId);
    invalidateExplorePages();
  }, [queryClient, artifactId, invalidateLiveState, invalidateExplorePages]);
  // A retried listing and the full dialog can each report the same artifact again.
  const counted = useRef(false);
  const published = useCallback(() => {
    if (!counted.current) {
      counted.current = true;
      void countPublished(artifactId);
    }
    refresh();
  }, [countPublished, artifactId, refresh]);

  const openMoreOptions = (review: ExploreSuggestionReview) => {
    const wiring = buildArtifactPublishWiring({
      artifactId,
      type: review.type,
      content: review.content,
      title: review.title,
      userId: String(userId),
      orgId: teamOrg?.id,
      reactFiles: review.files,
    });
    setMoreOptions(true);
    publishAndShare({
      title: review.title,
      ...(teamOrg ? { orgOption: { label: 'Team', hint: `Members of ${teamOrg.name}` } } : {}),
      ...wiring,
      publish: async (visibility, options) => {
        const result = await wiring.publish(visibility, options);
        published();
        return result;
      },
      onClose: () => {
        // The dialog can still change the page after publishing it.
        refresh();
        onClose();
      },
    });
  };

  return (
    <>
      {!moreOptions && (
        <ExploreReviewDialog
          artifactId={artifactId}
          title={title}
          onClose={onClose}
          onPublished={published}
          onMoreOptions={openMoreOptions}
        />
      )}
      {modal}
    </>
  );
}

export default ExploreReview;
