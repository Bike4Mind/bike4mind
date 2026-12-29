import React from 'react';
import { Button } from '@mui/joy';
import PublicIcon from '@mui/icons-material/Public';
import { useUser } from '@client/app/contexts/UserContext';
import { useShowMyPagesToEveryone } from '@client/app/hooks/data/explore';
import { useExploreAudienceCallout } from '@client/app/stores/useExploreAudienceCallout';
import { ExploreCallout } from './ExploreCallout';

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
    <ExploreCallout
      testId="explore-audience-callout"
      icon={<PublicIcon color="primary" />}
      title="Explore is now open to everyone"
      body={calloutBody(count)}
      actions={
        <>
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
        </>
      }
    />
  );
}

export default ExploreAudienceCallout;
