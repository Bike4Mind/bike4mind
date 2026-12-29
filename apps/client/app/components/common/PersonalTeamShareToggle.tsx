import React from 'react';
import { useTeamOrg } from '@client/app/hooks/useTeamOrg';
import { exploreListingBlocker } from './ExploreListingSteps';
import { ExploreListingToggle, type ExploreListingToggleProps } from './ExploreListingToggle';

export interface PersonalTeamShareToggleProps extends Pick<
  ExploreListingToggleProps,
  'publicId' | 'listed' | 'onListedChange' | 'isOwner' | 'disabled' | 'onGoToBlocker'
> {
  visibility: string;
  /** The page's access gate, which members of the team skip. */
  gate: 'passphrase' | 'domain' | null;
  /** The team the page is stored as shown to. Null when it is not shown to one. */
  teamOrganizationId: string | null;
  testIdPrefix: string;
}

const noAudienceChange = () => undefined;

/**
 * "Show to my team in Explore" on a personal page, beside the public "Show in Explore" switch: the two are
 * separate listings a page can be in at once. It turns on for the team the owner is working in, so with no
 * team there is nothing to offer, only a listing to turn off.
 */
export function PersonalTeamShareToggle({
  visibility,
  gate,
  teamOrganizationId,
  listed,
  ...toggle
}: PersonalTeamShareToggleProps) {
  const teamOrg = useTeamOrg();
  if (!teamOrg && !listed) return null;
  const sharedElsewhere = listed && !!teamOrganizationId && teamOrganizationId !== teamOrg?.id;
  return (
    <ExploreListingToggle
      {...toggle}
      listed={listed}
      audience="members"
      onAudienceChange={noAudienceChange}
      // Its gate does not matter here: members of the team skip it.
      blocker={exploreListingBlocker({ visibility, gate: null })}
      team={{ name: sharedElsewhere ? 'the team you chose' : teamOrg?.name, personalGate: gate }}
    />
  );
}
