import React from 'react';
import { Box, Chip, CircularProgress, Typography } from '@mui/joy';
import { useArtifactVersions, useSubscribeToArtifactVersions } from '@client/app/hooks/data/artifacts';
import { PanelHeading } from './ArtifactViewsPanel';
import { formatRelativeDate } from './artifactLibraryFormat';

export type ArtifactVersionsPanelProps = {
  artifactId: string;
  currentVersion: number;
  /** Dates the current version when no history is stored for the artifact. */
  updatedAt: Date | string;
  /** The version on screen. */
  selectedVersion: number;
  onSelect: (version: number) => void;
};

/** The detail side panel's version history, newest first; a click shows that version in the preview. */
export function ArtifactVersionsPanel({
  artifactId,
  currentVersion,
  updatedAt,
  selectedVersion,
  onSelect,
}: ArtifactVersionsPanelProps) {
  const { data: versions, isPending, error } = useArtifactVersions(artifactId);
  useSubscribeToArtifactVersions(artifactId);
  const history: Array<{ version: number; createdAt: Date | string }> =
    versions?.length === 0 ? [{ version: currentVersion, createdAt: updatedAt }] : (versions ?? []);
  const sorted = [...history].sort((a, b) => b.version - a.version);
  return (
    <Box component="section" aria-label="Versions" data-testid="artifact-versions-panel">
      <PanelHeading>Versions</PanelHeading>
      {isPending && <CircularProgress size="sm" />}
      {error && (
        <Typography level="body-sm" textColor="text.tertiary">
          Could not load versions.
        </Typography>
      )}
      <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
        {sorted.map(version => {
          const selected = version.version === selectedVersion;
          return (
            <li key={version.version}>
              <Box
                component="button"
                type="button"
                aria-pressed={selected}
                onClick={() => onSelect(version.version)}
                data-testid={`artifact-version-${version.version}`}
                sx={{
                  all: 'unset',
                  boxSizing: 'border-box',
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 1,
                  px: 1,
                  py: 0.75,
                  borderRadius: 'sm',
                  cursor: 'pointer',
                  bgcolor: selected ? 'background.level1' : 'transparent',
                  '&:hover': { bgcolor: 'background.level1' },
                  '&:focus-visible': { outline: '2px solid', outlineColor: 'focusVisible' },
                }}
              >
                <Typography level="body-sm" fontWeight={selected ? 'lg' : 'md'}>
                  v{version.version}
                </Typography>
                {version.version === currentVersion && (
                  <Chip size="sm" variant="soft" color="success" sx={{ minHeight: 18, fontSize: 'xs' }}>
                    Latest
                  </Chip>
                )}
                <Typography level="body-xs" textColor="text.tertiary" sx={{ ml: 'auto' }}>
                  {formatRelativeDate(version.createdAt)}
                </Typography>
              </Box>
            </li>
          );
        })}
      </Box>
    </Box>
  );
}

export default ArtifactVersionsPanel;
