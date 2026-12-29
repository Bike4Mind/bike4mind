import React, { useEffect, useMemo } from 'react';
import dynamic from 'next/dynamic';
import { Box, CircularProgress } from '@mui/joy';
import { HtmlArtifactSchema, type ExploreSuggestionReview } from '@bike4mind/common';
import { useReactArtifactSandbox } from '@client/app/hooks/useReactArtifactSandbox';

const HtmlArtifactViewer = dynamic(() => import('@client/app/components/Knowledge/HtmlArtifactViewer'), { ssr: false });

/** How long the sandbox may take to answer before the preview counts as failed. */
export const PREVIEW_TIMEOUT_MS = 20_000;

export function PreviewLoading() {
  return (
    <Box
      role="status"
      aria-label="Loading the preview"
      sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}
    >
      <CircularProgress size="sm" />
    </Box>
  );
}

type SandboxProps = { review: ExploreSuggestionReview; onReady: () => void; onError: () => void };

function ReactPreview({ review, onReady, onError }: SandboxProps) {
  const { iframeRef, iframeKey, src, isLoading, error } = useReactArtifactSandbox(
    review.content,
    review.dependencies,
    review.files
  );
  const posted = iframeKey > 0 && !isLoading;
  useEffect(() => {
    if (error) onError();
    else if (posted) onReady();
  }, [error, posted, onError, onReady]);
  if (iframeKey === 0) return null;
  return (
    <iframe
      key={iframeKey}
      ref={iframeRef}
      src={src}
      title={review.title}
      sandbox="allow-scripts"
      allow="autoplay"
      style={{ display: 'block', width: '100%', height: '100%', border: 'none' }}
    />
  );
}

function HtmlPreview({ review, onReady, onError }: SandboxProps) {
  const artifact = useMemo(() => {
    const now = new Date();
    const { artifactId: id, type, title, content, version } = review;
    return HtmlArtifactSchema.safeParse({
      id,
      type,
      title,
      content,
      version,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    }).data;
  }, [review]);
  useEffect(() => {
    if (!artifact) onError();
  }, [artifact, onError]);
  return artifact ? <HtmlArtifactViewer artifact={artifact} chromeless onReady={onReady} onError={onError} /> : null;
}

/** The artifact running in the same sandbox its panel uses, from exactly the content that would be published. */
export function ExploreReviewPreview({ ready, ...props }: SandboxProps & { ready: boolean }) {
  const { review, onError } = props;
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(onError, PREVIEW_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [ready, onError]);
  return (
    // White, as in the panel: the artifact draws on it unless it brings a background.
    <Box sx={{ position: 'relative', height: '100%', bgcolor: 'common.white' }}>
      {review.type === 'react' ? <ReactPreview {...props} /> : <HtmlPreview {...props} />}
      {!ready && <PreviewLoading />}
    </Box>
  );
}
