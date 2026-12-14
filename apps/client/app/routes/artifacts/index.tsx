import React from 'react';
import { Box, Typography } from '@mui/joy';
import { ArtifactLibrary } from '@client/app/components/artifacts/library/ArtifactLibrary';
import { scrollbarStyles } from '@client/app/utils/scrollbarStyles';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';

const ArtifactsPage: React.FC = () => {
  useDocumentTitle('Artifacts');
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
      <Box>
        <Typography level="h2">Artifacts</Typography>
        <Typography level="body-sm" textColor="text.tertiary">
          Everything you&apos;ve made, from notebooks, projects and the API. Publish any of them as a live link.
        </Typography>
      </Box>
      <ArtifactLibrary />
    </Box>
  );
};

export default ArtifactsPage;
