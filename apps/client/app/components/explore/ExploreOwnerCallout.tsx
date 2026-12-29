import React from 'react';
import { Button } from '@mui/joy';
import AddToPhotosOutlinedIcon from '@mui/icons-material/AddToPhotosOutlined';
import { useUser } from '@client/app/contexts/UserContext';
import { useExploreAddPagesCallout, useExploreAudienceCallout } from '@client/app/stores/useExploreAudienceCallout';
import { ExploreAudienceCallout } from './ExploreAudienceCallout';
import { ExploreCallout } from './ExploreCallout';

/** The owner's pages Explore could show, and the way to choose among them. */
export type AddablePages = { count: number; onChoose: React.MouseEventHandler<HTMLElement> };

function calloutBody(count: number): string {
  const pages = count === 1 ? "1 public page that isn't" : `${count.toLocaleString()} public pages that aren't`;
  return `You have ${pages} here yet. Pick the ones you want people to find.`;
}

type ExploreOwnerCalloutProps = { membersOnlyCount: number; addable: AddablePages };

/** At most one notice for someone with pages: first who sees the ones already here, then the ones that could be. */
export function ExploreOwnerCallout({ membersOnlyCount, addable }: ExploreOwnerCalloutProps) {
  const userId = useUser(state => state.currentUser?.id);
  const audienceDismissed = useExploreAudienceCallout(state => !userId || !!state.dismissedBy[String(userId)]);
  const addDismissed = useExploreAddPagesCallout(state => !userId || !!state.dismissedBy[String(userId)]);
  const dismiss = useExploreAddPagesCallout(state => state.dismiss);
  if (membersOnlyCount > 0 && !audienceDismissed) return <ExploreAudienceCallout count={membersOnlyCount} />;
  if (addable.count < 1 || addDismissed) return null;
  return (
    <ExploreCallout
      testId="explore-add-pages-callout"
      icon={<AddToPhotosOutlinedIcon color="primary" />}
      title="Add your pages to Explore"
      body={calloutBody(addable.count)}
      actions={
        <>
          <Button
            variant="plain"
            color="neutral"
            onClick={() => userId && dismiss(String(userId))}
            data-testid="explore-add-pages-callout-dismiss-btn"
          >
            Not now
          </Button>
          <Button onClick={addable.onChoose} data-testid="explore-add-pages-callout-choose-btn">
            Choose pages
          </Button>
        </>
      }
    />
  );
}
