import React from 'react';
import Image from 'next/image';
import { Link as RouterLink } from '@tanstack/react-router';
import { Box, Sheet, Typography } from '@mui/joy';
import useGetLogo from '@client/app/hooks/useGetLogo';
import { APP_NAME } from '@client/config/general';
import { ExploreSignInButton, ExploreSignUpButton, ExploreVisitorProvider } from './exploreVisitor';

function PublicExploreHeader() {
  const logoUrl = useGetLogo();
  return (
    <Sheet
      component="header"
      data-testid="explore-public-header"
      sx={{
        position: 'sticky',
        top: 0,
        zIndex: 2,
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        height: { xs: '3.5rem', sm: '3.75rem' },
        px: { xs: 2, sm: 3 },
        borderBottom: '1px solid',
        borderColor: 'divider',
      }}
    >
      <Box
        component={RouterLink}
        to="/explore"
        data-testid="explore-public-home-link"
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1.25,
          minWidth: 0,
          mr: 'auto',
          borderRadius: 'sm',
          color: 'text.primary',
          textDecoration: 'none',
        }}
      >
        <Box sx={{ position: 'relative', width: '1.75rem', height: '1.75rem', flex: 'none' }}>
          <Image src={logoUrl} alt={APP_NAME ? '' : 'Explore'} fill style={{ objectFit: 'contain' }} />
        </Box>
        {APP_NAME && (
          <Typography component="span" level="title-md" fontWeight="xl" noWrap>
            {APP_NAME}
          </Typography>
        )}
      </Box>
      <ExploreSignInButton testId="explore-public-signin-btn" variant="plain" color="neutral" sx={{ flex: 'none' }} />
      <ExploreSignUpButton testId="explore-public-signup-btn" sx={{ flex: 'none' }} />
    </Sheet>
  );
}

/** Explore for a visitor with no session: a small header in place of the app's navigation and providers. */
export function PublicExploreShell({ children }: { children: React.ReactNode }) {
  return (
    <ExploreVisitorProvider>
      <Box
        data-testid="explore-public-shell"
        sx={{
          display: 'flex',
          flexDirection: 'column',
          height: '100dvh',
          minWidth: 0,
          bgcolor: 'background.body',
        }}
      >
        <PublicExploreHeader />
        <Box component="main" sx={{ flex: 1, minHeight: 0, minWidth: 0 }}>
          {children}
        </Box>
      </Box>
    </ExploreVisitorProvider>
  );
}

export default PublicExploreShell;
