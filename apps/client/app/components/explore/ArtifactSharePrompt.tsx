import React, { useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Button } from '@mui/joy';
import ExploreOutlinedIcon from '@mui/icons-material/ExploreOutlined';
import { useArtifactSuggestion, useDismissSuggestion } from '@client/app/hooks/data/exploreSuggestions';
import { useExploreEnabled } from '@client/app/hooks/useExploreEnabled';
import { useStreamingState } from '@client/app/hooks/useStreamingState';
import { ExploreCallout } from './ExploreCallout';
import { useSuggestionShown } from './useSuggestionShown';

const ExploreReview = dynamic(() => import('./ExploreReview'), { ssr: false });

/** The server offers nothing with fewer saved versions, so there is no need to ask it. */
const MIN_VERSIONS = 3;

type PromptProps = {
  artifactId: string;
  /** The saved version on screen. */
  version: number;
  onReview: () => void;
  reviewButtonRef: React.RefObject<HTMLButtonElement | null>;
  /** Takes focus once the prompt has gone. */
  returnFocusRef: React.RefObject<HTMLElement | null>;
};

function SuggestedPrompt({ artifactId, version, onReview, reviewButtonRef, returnFocusRef }: PromptProps) {
  const suggestion = useArtifactSuggestion(artifactId, version);
  const dismiss = useDismissSuggestion();
  // A reply can be about to change the artifact.
  const isGenerating = useStreamingState(state => state.isAnyStreaming());
  const isShown = suggestion !== null && !isGenerating;
  useSuggestionShown('artifact', isShown);

  return (
    <>
      {isShown && (
        <ExploreCallout
          testId="artifact-share-prompt"
          attached
          icon={<ExploreOutlinedIcon color="primary" />}
          title="Share this in Explore?"
          body="It's private now. You can look it over before you publish it."
          actions={
            <>
              <Button
                variant="plain"
                color="neutral"
                onClick={() => {
                  returnFocusRef.current?.focus();
                  dismiss(artifactId);
                }}
                data-testid="artifact-share-prompt-dismiss-btn"
              >
                Not now
              </Button>
              <Button ref={reviewButtonRef} onClick={onReview} data-testid="artifact-share-prompt-review-btn">
                Review and publish
              </Button>
            </>
          }
        />
      )}
    </>
  );
}

function PromptWhereExploreIsOn(props: PromptProps) {
  const { available } = useExploreEnabled();
  return available ? <SuggestedPrompt {...props} /> : null;
}

type OpenArtifact = { id: string; version?: number; title: string };

/**
 * At the foot of an open artifact: asks its owner whether to share it. Draws nothing unless it can be. A review
 * that is open stays while a reply changes or replaces what is open behind it: it checks for changes itself.
 */
export function ArtifactSharePrompt({
  artifact,
  returnFocusRef,
}: {
  artifact: OpenArtifact | null;
  returnFocusRef: React.RefObject<HTMLElement | null>;
}) {
  const [reviewing, setReviewing] = useState<OpenArtifact | null>(null);
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const closeReview = () => {
    setReviewing(null);
    requestAnimationFrame(() => (reviewButtonRef.current ?? returnFocusRef.current)?.focus());
  };
  return (
    <>
      {artifact?.version && artifact.version >= MIN_VERSIONS && (
        <PromptWhereExploreIsOn
          key={artifact.id}
          artifactId={artifact.id}
          version={artifact.version}
          onReview={() => setReviewing(artifact)}
          reviewButtonRef={reviewButtonRef}
          returnFocusRef={returnFocusRef}
        />
      )}
      {reviewing && (
        <ExploreReview artifactId={reviewing.id} title={reviewing.title} surface="artifact" onClose={closeReview} />
      )}
    </>
  );
}
