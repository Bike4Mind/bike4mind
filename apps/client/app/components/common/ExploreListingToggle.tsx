import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Box, Button, FormControl, FormHelperText, FormLabel, Switch, Typography } from '@mui/joy';
import ExploreOutlinedIcon from '@mui/icons-material/ExploreOutlined';
import LockIcon from '@mui/icons-material/Lock';
import GroupsOutlinedIcon from '@mui/icons-material/GroupsOutlined';
import { useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import type { ExploreAudience } from '@bike4mind/common';
import { getBrandName } from '@client/config/general';
import {
  updatePublishedListedForTeam,
  updatePublishedListedInExplore,
  type PublishAccessGateRead,
} from '@client/app/utils/publishApi';
import { useExploreEnabled } from '@client/app/hooks/useExploreEnabled';
import { ExploreListingSteps, type ExploreListingBlocker } from './ExploreListingSteps';

type GateKind = NonNullable<PublishAccessGateRead>['kind'];

export const EXPLORE_LISTING_COPY = {
  label: 'Show in Explore',
  helper: 'Anyone signed in to Bike4Mind can find this page in Explore, shown with your name and avatar.',
  // The next three apply once Explore is open to signed-out visitors.
  everyoneHelper: 'Anyone can find this page in Explore, even without signing in. It shows your name and avatar.',
  membersHelper: (brand: string) =>
    `People signed in to ${brand} can find this page in Explore. It shows your name and avatar.`,
  membersNote: "Visitors who aren't signed in can't find it yet.",
  showToEveryone: 'Show to everyone',
  everyoneToast: 'Now shown to everyone',
  blockedHelper: (blocker: ExploreListingBlocker, teamOffered = false): string => {
    switch (blocker.kind) {
      case 'private':
        return teamOffered
          ? 'This page is private. Share it with your team or make it public to show it in Explore.'
          : "This page is private, so it can't be shown in Explore.";
      case 'not-public':
        return "This page isn't public, so it can't be shown in Explore.";
      case 'passphrase':
        return "This page has a passphrase, so it can't be shown to everyone in Explore.";
      case 'domain':
        return "Only certain email domains can open this page, so it can't be shown to everyone in Explore.";
      case 'unsaved':
        return `Not saved yet. Click ${blocker.saveLabel} above to finish.`;
    }
  },
  ownerOnlyHelper: "Only the page's owner can add it, because the card shows their name.",
  listedToast: 'Listed in Explore',
  removedToast: 'Removed from Explore',
  teamLabel: 'Show to my team in Explore',
  teamHelper: (team = 'your team') =>
    `Members of ${team} can find this page in Explore, shown with your name and avatar.`,
  // A personal page's gate is not asked of the team, so the helper must say so: turning it on agrees to that.
  teamGatedHelper: (gate: GateKind, team = 'your team') =>
    `Members of ${team} can find this page in Explore and open it ${
      gate === 'passphrase' ? 'without the passphrase' : 'with any email address'
    }. It shows your name and avatar.`,
  personalIneligibleHelper: 'Make the page public, with or without a passphrase, to show it to your team.',
  teamListedToast: 'Shown to your team in Explore',
  failedToast: "Couldn't update Explore. Try again.",
} as const;

export interface ExploreListingToggleProps {
  /** The live page to save to. Absent before the first publish, when the choice is only held. */
  publicId?: string;
  listed: boolean;
  onListedChange: (next: boolean) => void;
  /** Who a listed page is shown to. A page listed before Explore opened to signed-out visitors stays at `members`. */
  audience: ExploreAudience;
  onAudienceChange: (next: ExploreAudience) => void;
  /** What keeps the page out, or null in the only states the server keeps a listing in: public with no access
   *  gate, a Team page, or for the team a public personal page (exploreListedFilter). */
  blocker: ExploreListingBlocker | null;
  /** Takes the owner to the setting `blocker` names. Must never change it. */
  onGoToBlocker?: () => void;
  /** The switch's input, for a dialog that moves focus here once the page can be listed. */
  switchRef?: React.Ref<HTMLInputElement>;
  /**
   * Set on a page published to a team, which has its own listing (`listedForTeam`): `listed` then means that
   * one. `name` is absent when the viewer is not working in that team. `personalGate` is set (null for none)
   * on a personal page its owner shows to their team, whose members skip that gate.
   */
  team?: { name?: string; personalGate?: GateKind | null };
  /** A page that cannot be listed yet could be shared with a team instead of made public. */
  teamOffered?: boolean;
  /** The card shows the owner's name and avatar, so only the owner can turn it on; anyone managing it can turn it off. */
  isOwner: boolean;
  /** The surrounding dialog is mid-save. */
  disabled?: boolean;
  testIdPrefix?: string;
}

function failureMessage(err: unknown): string {
  if (isAxiosError(err)) {
    const serverMessage = (err.response?.data as { error?: unknown } | undefined)?.error;
    if (typeof serverMessage === 'string' && serverMessage) return serverMessage;
  }
  return EXPLORE_LISTING_COPY.failedToast;
}

/**
 * Consent for the Explore gallery, separate from "List in search engines" because a gallery card
 * carries the author's name and avatar. Unlike DiscoverableToggle it stays visible (disabled) on a
 * page that cannot be listed, so the owner learns what would make it eligible.
 *
 * Controlled: the parent holds the value, so the share dialog can hold the choice until it publishes.
 * With a `publicId` each change saves at once, optimistic with rollback.
 */
export function ExploreListingToggle({
  publicId,
  listed,
  onListedChange,
  audience,
  onAudienceChange,
  blocker,
  onGoToBlocker,
  switchRef,
  team,
  teamOffered = false,
  isOwner,
  disabled = false,
  testIdPrefix = 'explore-listing',
}: ExploreListingToggleProps) {
  const eligible = blocker === null;
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [widening, setWidening] = useState(false);
  const { available: exploreAvailable, publicOpen } = useExploreEnabled();
  const listingViewRevision = useRef(0);
  useLayoutEffect(() => {
    return () => {
      listingViewRevision.current += 1;
    };
  }, [publicId]);

  // A held choice must not re-arm itself if the page is widened again later. A saved listing is the
  // parent's to clear, once its visibility or gate write has succeeded (the server clears it then).
  useEffect(() => {
    if (!publicId && !eligible && listed) onListedChange(false);
  }, [publicId, eligible, listed, onListedChange]);

  // With Explore switched off there is no listing to offer (admins excepted); stored ones are kept.
  if (!exploreAvailable) return null;

  const blockedForNonOwner = !isOwner && !listed;
  const membersOnly = !team && publicOpen && eligible && listed && audience === 'members';
  const busy = saving || widening;
  const isPersonalShare = team?.personalGate !== undefined;
  const locked = !eligible || blockedForNonOwner;
  const goToBlocker = eligible || blockedForNonOwner ? undefined : onGoToBlocker;
  const helper = blockedForNonOwner
    ? EXPLORE_LISTING_COPY.ownerOnlyHelper
    : blocker
      ? isPersonalShare
        ? EXPLORE_LISTING_COPY.personalIneligibleHelper
        : EXPLORE_LISTING_COPY.blockedHelper(blocker, teamOffered)
      : team
        ? team.personalGate
          ? EXPLORE_LISTING_COPY.teamGatedHelper(team.personalGate, team.name)
          : EXPLORE_LISTING_COPY.teamHelper(team.name)
        : !publicOpen
          ? EXPLORE_LISTING_COPY.helper
          : membersOnly
            ? EXPLORE_LISTING_COPY.membersHelper(getBrandName())
            : EXPLORE_LISTING_COPY.everyoneHelper;

  // Explore's first page counts the caller's pages that are still for signed-in people only.
  const refreshLists = () => {
    void queryClient.invalidateQueries({ queryKey: ['artifact-library'] });
    void queryClient.invalidateQueries({ queryKey: ['explore'] });
  };

  const onToggle = async (next: boolean) => {
    if (busy) return;
    // The text beside the switch says who will see the page, so turning it on agrees to exactly that.
    const nextAudience: ExploreAudience = next && publicOpen ? 'everyone' : 'members';
    onListedChange(next);
    if (!team) onAudienceChange(nextAudience);
    if (!publicId) return;
    const viewRevision = listingViewRevision.current;
    setSaving(true);
    try {
      if (team) await updatePublishedListedForTeam(publicId, next);
      else await updatePublishedListedInExplore(publicId, next, nextAudience === 'everyone' ? nextAudience : undefined);
      const listedToast = team ? EXPLORE_LISTING_COPY.teamListedToast : EXPLORE_LISTING_COPY.listedToast;
      toast.success(next ? listedToast : EXPLORE_LISTING_COPY.removedToast);
      refreshLists();
    } catch (err) {
      // The write was for the live page. Its rollback must only affect that page's view.
      if (viewRevision === listingViewRevision.current) {
        onListedChange(!next);
        if (!team) onAudienceChange(audience);
      }
      toast.error(failureMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const onShowToEveryone = async () => {
    if (busy) return;
    if (!publicId) {
      onAudienceChange('everyone');
      return;
    }
    const viewRevision = listingViewRevision.current;
    setWidening(true);
    try {
      await updatePublishedListedInExplore(publicId, true, 'everyone');
      if (viewRevision === listingViewRevision.current) onAudienceChange('everyone');
      toast.success(EXPLORE_LISTING_COPY.everyoneToast);
      refreshLists();
    } catch (err) {
      toast.error(failureMessage(err));
    } finally {
      setWidening(false);
    }
  };

  const control = (
    <FormControl
      orientation="horizontal"
      sx={{
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: 1,
      }}
      data-testid={`${testIdPrefix}-control`}
    >
      {/* flex: 1 + minWidth: 0 here and flexShrink: 0 on the Switch keep the long helper from squeezing
          the switch on narrow screens, as in DiscoverableToggle. */}
      <Box
        sx={{ display: 'flex', alignItems: 'center', gap: 1, flex: 1, minWidth: 0 }}
        data-testid={`${testIdPrefix}-text`}
      >
        {isPersonalShare ? <GroupsOutlinedIcon fontSize="small" /> : <ExploreOutlinedIcon fontSize="small" />}
        <Box>
          <FormLabel sx={{ mb: 0 }}>{team ? EXPLORE_LISTING_COPY.teamLabel : EXPLORE_LISTING_COPY.label}</FormLabel>
          {/* FormHelperText so it lands in the switch's aria-describedby. */}
          <FormHelperText
            aria-live="polite"
            sx={{ color: locked ? 'text.secondary' : 'text.tertiary' }}
            data-testid={`${testIdPrefix}-helper`}
          >
            {helper}
          </FormHelperText>
        </Box>
      </Box>
      {/* A disabled switch takes no clicks, so its wrapper offers the mouse the jump the blocking step has. */}
      <Box
        onClick={goToBlocker}
        data-testid={`${testIdPrefix}-switch-area`}
        sx={{ display: 'flex', flexShrink: 0, cursor: goToBlocker ? 'pointer' : undefined }}
      >
        <Switch
          checked={listed && eligible}
          disabled={disabled || busy || locked}
          sx={{ flexShrink: 0, ...(locked && { pointerEvents: 'none' }) }}
          data-testid={`${testIdPrefix}-switch`}
          onChange={e => void onToggle(e.target.checked)}
          slotProps={{
            // On the INPUT slot, not the root, so a test can read `.checked`.
            input: { ref: switchRef, 'data-testid': `${testIdPrefix}-toggle` },
            ...(locked && {
              track: { sx: { border: '1px dashed', borderColor: 'text.tertiary', bgcolor: 'transparent' } },
              thumb: {
                sx: { bgcolor: 'transparent', color: 'text.secondary', display: 'grid', placeItems: 'center' },
                children: <LockIcon sx={{ fontSize: '0.875rem' }} data-testid={`${testIdPrefix}-lock`} />,
              },
            }),
          }}
        />
      </Box>
    </FormControl>
  );
  // The team row names its one requirement in its helper, and sits right under this row's steps.
  if (blocker && !blockedForNonOwner && !isPersonalShare) {
    return (
      <Box>
        {control}
        <ExploreListingSteps blocker={blocker} onGoToBlocker={goToBlocker} testIdPrefix={testIdPrefix} />
      </Box>
    );
  }
  if (!membersOnly) return control;

  return (
    <Box>
      {control}
      <Box
        data-testid={`${testIdPrefix}-audience-note`}
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1.25,
          mt: 1.25,
          px: 1.5,
          py: 1.25,
          borderRadius: 'md',
          bgcolor: 'background.surface2',
        }}
      >
        <Typography level="body-xs" textColor="text.secondary" sx={{ flex: 1, minWidth: 0 }}>
          {EXPLORE_LISTING_COPY.membersNote}
        </Typography>
        {/* Only the owner can agree to a wider audience for their name and avatar. */}
        {isOwner && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            loading={widening}
            disabled={disabled || busy}
            onClick={() => void onShowToEveryone()}
            data-testid={`${testIdPrefix}-show-to-everyone-btn`}
            sx={{ flexShrink: 0 }}
          >
            {EXPLORE_LISTING_COPY.showToEveryone}
          </Button>
        )}
      </Box>
    </Box>
  );
}

export default ExploreListingToggle;
