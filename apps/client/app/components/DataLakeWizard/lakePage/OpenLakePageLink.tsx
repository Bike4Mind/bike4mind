import type { MouseEvent } from 'react';
import type { SxProps } from '@mui/joy/styles/types';
import { Button } from '@mui/joy';
import ArrowForwardIcon from '@mui/icons-material/ArrowForward';
import { Link as RouterLink } from '@tanstack/react-router';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';

/** "Open page": a link to the lake's own page (`/lakes/$lakeId`) from the manager modal's lake views. */
export default function OpenLakePageLink({ lakeId, testId, sx }: { lakeId: string; testId: string; sx?: SxProps }) {
  return (
    <Button
      component={RouterLink}
      to={`/lakes/${encodeURIComponent(lakeId)}`}
      size="sm"
      variant="plain"
      color="primary"
      endDecorator={<ArrowForwardIcon sx={{ fontSize: 16 }} />}
      data-testid={testId}
      // Every caller sits inside the manager modal, which would otherwise stay open over the page.
      // stopPropagation keeps a Discover card's own click (its inline viewer) from firing too.
      onClick={(e: MouseEvent) => {
        e.stopPropagation();
        useDataLakeWizardStore.getState().closeManager();
      }}
      sx={{ flexShrink: 0, ...sx }}
    >
      Open page
    </Button>
  );
}
