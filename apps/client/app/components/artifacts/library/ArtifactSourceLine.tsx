import React from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import { Link } from '@mui/joy';
import type { IArtifactDocument } from '@bike4mind/common';
import { getArtifactSource } from './artifactSource';

type SourceFields = Pick<IArtifactDocument, 'sessionId' | 'projectId'> & {
  sourceExists: boolean | null;
  sourceName: string | null;
};

/**
 * Where the artifact's notebook or project lives, when it still exists and the caller can open it
 * (the API withholds the name otherwise). Null for a standalone, a deleted or an unreadable source.
 */
export function getArtifactSourceLink(artifact: SourceFields): { kind: 'notebook' | 'project'; to: string } | null {
  const source = getArtifactSource(artifact);
  if (source.kind === 'standalone' || artifact.sourceExists !== true || artifact.sourceName === null) return null;
  return source.kind === 'notebook'
    ? { kind: 'notebook', to: `/notebooks/${source.sessionId}` }
    : { kind: 'project', to: `/projects/${source.projectId}` };
}

/**
 * The "From ..." line under an artifact's title. The name links to its notebook or project; the link
 * stops propagation so a click inside a row link does not also open the artifact.
 */
export function ArtifactSourceLine({ artifact }: { artifact: SourceFields }) {
  const source = getArtifactSource(artifact);
  if (source.kind === 'standalone' || artifact.sourceExists === null) return <>From API</>;
  if (artifact.sourceExists === false) return <>From a deleted {source.kind}</>;
  const link = getArtifactSourceLink(artifact);
  if (!link) return <>From a {source.kind}</>;
  return (
    <>
      From{' '}
      <Link
        component={RouterLink}
        to={link.to}
        onClick={(event: React.MouseEvent) => event.stopPropagation()}
        color="neutral"
        underline="hover"
        // Inline, not Joy's inline-flex, so a long name is cut by the line's ellipsis instead of vanishing.
        sx={{ display: 'inline', fontWeight: 500, color: 'inherit', textDecorationColor: 'currentColor' }}
        data-testid="artifact-source-link"
      >
        {artifact.sourceName || `Untitled ${source.kind}`}
      </Link>{' '}
      {source.kind}
    </>
  );
}
