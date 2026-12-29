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
  title: string;
  /** Takes focus once the prompt has gone. */
  returnFocusRef: React.RefObject<HTMLElement | null>;
};

function SuggestedPrompt({ artifactId, version, title, returnFocusRef }: PromptProps) {
  const suggestion = useArtifactSuggestion(artifactId, version);
  const dismiss = useDismissSuggestion();
  const [reviewing, setReviewing] = useState(false);
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  // A reply can be about to change the artifact. A review that is already open stays: it checks for that itself.
  const isGenerating = useStreamingState(state => state.isAnyStreaming());
  const isShown = suggestion !== null && !isGenerating;
  useSuggestionShown('artifact', isShown);

  const closeReview = () => {
    setReviewing(false);
    requestAnimationFrame(() => (reviewButtonRef.current ?? returnFocusRef.current)?.focus());
  };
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
              <Button
                ref={reviewButtonRef}
                onClick={() => setReviewing(true)}
                data-testid="artifact-share-prompt-review-btn"
              >
                Review and publish
              </Button>
            </>
          }
        />
      )}
      {reviewing && <ExploreReview artifactId={artifactId} title={title} surface="artifact" onClose={closeReview} />}
    </>
  );
}

/** At the foot of an open artifact: asks its owner whether to share it. Draws nothing unless it can be. */
export function ArtifactSharePrompt({ version, ...props }: Omit<PromptProps, 'version'> & { version?: number }) {
  const { available } = useExploreEnabled();
  if (!available || !version || version < MIN_VERSIONS) return null;
  return <SuggestedPrompt key={props.artifactId} version={version} {...props} />;
}
