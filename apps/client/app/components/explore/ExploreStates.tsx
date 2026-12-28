import React from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import { Box, Button, Sheet, Skeleton, Typography, type ColorPaletteProp } from '@mui/joy';
import ExploreOutlinedIcon from '@mui/icons-material/ExploreOutlined';
import SearchOffIcon from '@mui/icons-material/SearchOff';
import CloudOffIcon from '@mui/icons-material/CloudOff';
import RefreshIcon from '@mui/icons-material/Refresh';
import { ExploreSignInButton, ExploreSignUpButton, useExploreVisitor } from './exploreVisitor';

type StateProps = {
  testId: string;
  icon: React.ReactNode;
  color: ColorPaletteProp;
  title: string;
  body: string;
  action: React.ReactNode;
};

/** The shared frame of Explore's empty, no-results and error states. */
function ExploreState({ testId, icon, color, title, body, action }: StateProps) {
  return (
    <Sheet
      variant="outlined"
      data-testid={testId}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        textAlign: 'center',
        gap: 1,
        py: '4.5rem',
        px: '1.5rem',
        borderStyle: 'dashed',
        borderRadius: '1rem',
        bgcolor: 'transparent',
      }}
    >
      <Box
        aria-hidden
        sx={{
          width: '4rem',
          height: '4rem',
          mb: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: '1.125rem',
          bgcolor: `${color}.softBg`,
          color: `${color}.softColor`,
          '& svg': { fontSize: '1.875rem' },
        }}
      >
        {icon}
      </Box>
      <Typography level="title-lg" component="h2">
        {title}
      </Typography>
      <Typography level="body-sm" textColor="text.secondary" sx={{ maxWidth: '28rem' }}>
        {body}
      </Typography>
      <Box sx={{ mt: 1.5 }}>{action}</Box>
    </Sheet>
  );
}

export function ExploreEmpty() {
  const visitor = useExploreVisitor();
  if (visitor) {
    const closed = visitor.signUp === 'closed';
    return (
      <ExploreState
        testId="explore-empty"
        icon={<ExploreOutlinedIcon />}
        color="primary"
        title="Explore is just getting started"
        body={`Pages people share here will show up soon.${closed ? '' : ' Sign up to add one of yours.'}`}
        action={
          closed ? (
            <ExploreSignInButton testId="explore-empty-signin-btn" />
          ) : (
            <ExploreSignUpButton testId="explore-empty-signup-btn" />
          )
        }
      />
    );
  }
  return (
    <ExploreState
      testId="explore-empty"
      icon={<ExploreOutlinedIcon />}
      color="primary"
      title="Explore is just getting started"
      body="Publish a page and turn on Show in Explore to be one of the first."
      action={
        <Button component={RouterLink} to="/artifacts" data-testid="explore-empty-artifacts-btn">
          Go to my artifacts
        </Button>
      }
    />
  );
}

/** `term` is the search text, or `#tag` when only a tag filters the list. */
export function ExploreNoResults({ term, onClear }: { term: string; onClear: () => void }) {
  return (
    <ExploreState
      testId="explore-no-results"
      icon={<SearchOffIcon />}
      color="neutral"
      title={term ? `Nothing matches "${term}"` : 'Nothing matches these filters'}
      body="Try another word or clear the filters."
      action={
        <Button variant="outlined" color="neutral" onClick={onClear} data-testid="explore-clear-filters-btn">
          Clear filters
        </Button>
      }
    />
  );
}

export function ExploreError({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
  return (
    <ExploreState
      testId="explore-error"
      icon={<CloudOffIcon />}
      color="danger"
      title="Couldn't load Explore"
      body="Check your connection and try again."
      action={
        <Button startDecorator={<RefreshIcon />} loading={retrying} onClick={onRetry} data-testid="explore-retry-btn">
          Try again
        </Button>
      }
    />
  );
}

export function ExploreSpotlightSkeleton() {
  return (
    <Sheet
      variant="outlined"
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: '1fr', sm: '1.25fr 1fr' },
        borderRadius: '1rem',
        overflow: 'hidden',
      }}
    >
      <Box sx={{ position: 'relative', minHeight: { xs: '11rem', sm: '16rem' } }}>
        <Skeleton variant="overlay" />
      </Box>
      <Box sx={{ p: { xs: 2, sm: 3 }, display: 'flex', flexDirection: 'column', gap: 1 }}>
        <Skeleton variant="text" level="body-xs" width="30%" />
        <Skeleton variant="text" level="h3" width="80%" />
        <Skeleton variant="text" level="body-md" width="95%" />
        <Skeleton variant="text" level="body-md" width="70%" />
        <Skeleton variant="text" level="body-sm" width="50%" />
      </Box>
    </Sheet>
  );
}

export function ExploreCardSkeleton() {
  return (
    <Sheet
      variant="outlined"
      data-testid="explore-card-skeleton"
      sx={{ borderRadius: '0.75rem', overflow: 'hidden', height: '100%' }}
    >
      <Skeleton variant="rectangular" sx={{ aspectRatio: '16 / 10', width: '100%', height: 'auto' }} />
      <Box sx={{ p: 1.5 }}>
        <Skeleton variant="text" level="title-md" width="70%" />
        <Skeleton variant="text" level="body-sm" width="95%" />
        <Skeleton variant="text" level="body-sm" width="60%" />
        <Skeleton variant="text" level="body-xs" width="45%" sx={{ mt: 1 }} />
      </Box>
    </Sheet>
  );
}

export function ExploreRailSkeleton() {
  return (
    <Sheet
      variant="outlined"
      sx={{ borderRadius: '0.75rem', p: '1rem', display: 'flex', flexDirection: 'column', gap: 1.25 }}
    >
      <Skeleton variant="text" level="body-xs" width="45%" />
      {Array.from({ length: 4 }, (_, index) => (
        <Box key={index} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Skeleton variant="circular" width="1.875rem" height="1.875rem" />
          <Box sx={{ flex: 1 }}>
            <Skeleton variant="text" level="body-sm" width="60%" />
            <Skeleton variant="text" level="body-xs" width="35%" />
          </Box>
        </Box>
      ))}
    </Sheet>
  );
}
