import React from 'react';
import { Box, Button, Sheet, Typography } from '@mui/joy';
import PublicIcon from '@mui/icons-material/Public';
import { useUser } from '@client/app/contexts/UserContext';
import { useShowMyPagesToEveryone } from '@client/app/hooks/data/explore';
import { useExploreAudienceCallout } from '@client/app/stores/useExploreAudienceCallout';

function calloutBody(count: number): string {
  return count === 1
    ? '1 of your pages is only shown to people who are signed in. Show it to everyone, with your name and avatar?'
    : `${count.toLocaleString()} of your pages are only shown to people who are signed in. Show them to everyone, with your name and avatar?`;
}

/** Asks an owner whose pages were listed for signed-in people only whether to show them to everyone. */
export function ExploreAudienceCallout({ count }: { count: number }) {
  const userId = useUser(state => state.currentUser?.id);
  const dismissed = useExploreAudienceCallout(state => !userId || !!state.dismissedBy[String(userId)]);
  const dismiss = useExploreAudienceCallout(state => state.dismiss);
  const { mutate, isPending } = useShowMyPagesToEveryone();
  if (dismissed || count < 1) return null;
  return (
    <Sheet
      component="section"
      variant="soft"
      color="primary"
      aria-labelledby="explore-audience-callout-title"
      data-testid="explore-audience-callout"
      sx={{
        display: 'flex',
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
      <PublicIcon color="primary" />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography id="explore-audience-callout-title" level="title-sm" component="h2" textColor="text.primary">
          Explore is now open to everyone
        </Typography>
        <Typography level="body-sm" textColor="text.secondary">
          {calloutBody(count)}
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
        <Button
          variant="plain"
          color="neutral"
          disabled={isPending}
          onClick={() => userId && dismiss(String(userId))}
          data-testid="explore-audience-callout-dismiss-btn"
        >
          Not now
        </Button>
        <Button loading={isPending} onClick={() => mutate()} data-testid="explore-audience-callout-confirm-btn">
          Show to everyone
        </Button>
      </Box>
    </Sheet>
  );
}

export default ExploreAudienceCallout;
