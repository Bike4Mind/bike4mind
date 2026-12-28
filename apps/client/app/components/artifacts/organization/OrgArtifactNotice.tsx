import React from 'react';
import { Box, Typography } from '@mui/joy';

/** The strip under the header: an update that landed, a newer version, or sharing turned off. */
export function OrgArtifactNotice({
  title,
  detail,
  action,
  'data-testid': testId,
}: {
  title: string;
  detail?: string;
  action?: React.ReactNode;
  'data-testid': string;
}) {
  return (
    <Box
      role="status"
      data-testid={testId}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        px: { xs: 2, sm: 3 },
        py: 1,
        // This theme's primary.softBg is plain white in light mode, so tint from the primary color itself.
        bgcolor: 'rgba(var(--joy-palette-primary-mainChannel) / 0.14)',
        borderBottom: '1px solid',
        borderColor: 'divider',
      }}
    >
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography level="title-sm" textColor="text.primary">
          {title}
        </Typography>
        {detail && (
          <Typography level="body-xs" textColor="text.primary">
            {detail}
          </Typography>
        )}
      </Box>
      {action}
    </Box>
  );
}
