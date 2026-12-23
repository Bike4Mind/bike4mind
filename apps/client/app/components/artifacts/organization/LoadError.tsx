import React from 'react';
import { Box, Button, Typography } from '@mui/joy';

/** One line inside a dialog for a part that did not load. */
export function LoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <Box
      role="alert"
      sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 1 }}
      data-testid="org-artifact-load-error"
    >
      <Typography level="body-sm">Couldn&apos;t load this.</Typography>
      <Button size="sm" variant="plain" onClick={onRetry} data-testid="org-artifact-load-error-retry-btn">
        Try again
      </Button>
    </Box>
  );
}
