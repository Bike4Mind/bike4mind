import React, { useId } from 'react';
import { Box, Sheet, Typography } from '@mui/joy';

type ExploreCalloutProps = {
  testId: string;
  icon: React.ReactNode;
  title: string;
  body: string;
  actions: React.ReactNode;
};

/** The shared frame of the notices only the owner of some pages sees at the top of Explore. */
export function ExploreCallout({ testId, icon, title, body, actions }: ExploreCalloutProps) {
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
        flexWrap: { xs: 'wrap', sm: 'nowrap' },
        alignItems: 'center',
        gap: 1.75,
        px: 2,
        py: 1.75,
        borderRadius: '0.75rem',
        border: '1px solid',
        borderColor: 'divider',
      }}
    >
      {icon}
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography id={titleId} level="title-sm" component="h2" textColor="text.primary">
          {title}
        </Typography>
        <Typography level="body-sm" textColor="text.secondary">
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
