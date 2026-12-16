import React, { useCallback } from 'react';
import { getRouteApi } from '@tanstack/react-router';
import { Box, Typography } from '@mui/joy';
import { ArtifactLibrary } from '@client/app/components/artifacts/library/ArtifactLibrary';
import {
  compactArtifactLibrarySearch,
  type ArtifactLibrarySearch,
} from '@client/app/components/artifacts/library/artifactLibrarySearch';
import { scrollbarStyles } from '@client/app/utils/scrollbarStyles';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';

const routeApi = getRouteApi('/layout/artifacts');

const ArtifactsPage: React.FC = () => {
  useDocumentTitle('Artifacts');
  const search = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  // Filter changes replace the history entry, so Back leaves the page instead of undoing a chip.
  const onSearchChange = useCallback(
    (next: ArtifactLibrarySearch) => void navigate({ search: compactArtifactLibrarySearch(next), replace: true }),
    [navigate]
  );
  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        p: { xs: 2, sm: 3 },
        minWidth: 0,
        gap: 2,
        overflowY: 'auto',
        ...scrollbarStyles,
      }}
      data-testid="artifacts-page"
    >
      <ArtifactLibrary
        search={search}
        onSearchChange={onSearchChange}
        heading={
          <>
            <Typography level="h2">Artifacts</Typography>
            <Typography level="body-sm" textColor="text.tertiary">
              Everything you&apos;ve made and published: artifacts, published replies and files. Live pages come first.
            </Typography>
          </>
        }
      />
    </Box>
  );
};

export default ArtifactsPage;
