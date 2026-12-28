import React from 'react';
import { Box, Sheet, Typography } from '@mui/joy';
import { getBrandName } from '@client/config/general';
import { ExploreSignUpButton, useExploreVisitor } from './exploreVisitor';

/** Invites a signed-out visitor to add a page of their own. Not drawn where registration is closed. */
export function ExploreSignUpStrip() {
  const visitor = useExploreVisitor();
  if (visitor?.signUp !== 'open') return null;
  return (
    <Sheet
      component="section"
      aria-labelledby="explore-public-join-title"
      data-testid="explore-public-join"
      sx={{
        mt: 3.5,
        p: 3,
        display: 'flex',
        flexDirection: { xs: 'column', sm: 'row' },
        alignItems: { xs: 'stretch', sm: 'center' },
        gap: 2.5,
        borderRadius: '1rem',
        border: '1px solid',
        borderColor: 'divider',
        backgroundColor: theme =>
          `color-mix(in srgb, ${theme.vars.palette.primary.solidBg} 8%, ${theme.vars.palette.background.surface})`,
      }}
    >
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography id="explore-public-join-title" level="title-lg" component="h2" textColor="text.primary">
          Make your own
        </Typography>
        <Typography level="body-sm" textColor="text.secondary">
          {`Build a page in ${getBrandName()} and share it here.`}
        </Typography>
      </Box>
      <ExploreSignUpButton testId="explore-public-join-signup-btn" sx={{ flex: 'none' }} />
    </Sheet>
  );
}

export default ExploreSignUpStrip;
