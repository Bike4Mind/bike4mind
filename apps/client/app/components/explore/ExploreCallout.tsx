import React, { useId } from 'react';
import { Box, Sheet, Typography } from '@mui/joy';

type ExploreCalloutProps = {
  testId: string;
  icon: React.ReactNode;
  title: string;
  body: string;
  actions: React.ReactNode;
  /** Joined to the edge of the panel it sits in, instead of standing on its own. */
  attached?: boolean;
};

/** The shared frame of the notices only an owner sees about their own pages and artifacts. */
export function ExploreCallout({ testId, icon, title, body, actions, attached = false }: ExploreCalloutProps) {
  const titleId = useId();
  return (
    <Sheet
      component="section"
      variant="soft"
      color="primary"
      aria-labelledby={titleId}
      data-testid={testId}
      sx={{
        display: 'flex',
        flexShrink: 0,
        // A panel can be narrow in a wide window, so there the buttons wrap by the room there is.
        flexWrap: attached ? 'wrap' : { xs: 'wrap', sm: 'nowrap' },
        alignItems: 'center',
        // On a phone the panel gets half the screen, and the artifact needs most of that.
        gap: attached ? { xs: 1, sm: 1.75 } : 1.75,
        px: 2,
        py: attached ? { xs: 1, sm: 1.75 } : 1.75,
        borderRadius: attached ? 0 : '0.75rem',
        border: '1px solid',
        borderColor: 'divider',
        ...(attached && { borderWidth: '1px 0 0' }),
      }}
    >
      <Box sx={{ display: { xs: attached ? 'none' : 'flex', sm: 'flex' }, flex: 'none' }}>{icon}</Box>
      <Box sx={{ flex: attached ? '1 1 14rem' : 1, minWidth: 0 }}>
        <Typography id={titleId} level="title-sm" component="h2" textColor="text.primary">
          {title}
        </Typography>
        <Typography
          level="body-sm"
          textColor="text.secondary"
          sx={attached ? { fontSize: { xs: 'xs', sm: 'sm' } } : undefined}
        >
          {body}
        </Typography>
      </Box>
      <Box
        sx={{
          display: 'flex',
          gap: 1,
          flex: 'none',
          width: { xs: '100%', sm: 'auto' },
          '& > *': { flex: { xs: 1, sm: 'none' } },
        }}
      >
        {actions}
      </Box>
    </Sheet>
  );
}
