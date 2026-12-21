import React, { useEffect, useState } from 'react';
import { Box, FormControl, FormHelperText, FormLabel, Switch } from '@mui/joy';
import ExploreOutlinedIcon from '@mui/icons-material/ExploreOutlined';
import { useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { updatePublishedListedInExplore } from '@client/app/utils/publishApi';
import { useExploreEnabled } from '@client/app/hooks/useExploreEnabled';

export const EXPLORE_LISTING_COPY = {
  label: 'Show in Explore',
  helper: 'Anyone signed in to Bike4Mind can find this page in Explore, shown with your name and avatar.',
  ineligibleHelper: 'Make the page public with no passphrase to show it in Explore.',
  ownerOnlyHelper: "Only the page's owner can show it in Explore.",
  listedToast: 'Listed in Explore',
  removedToast: 'Removed from Explore',
  failedToast: "Couldn't update Explore. Try again.",
} as const;

export interface ExploreListingToggleProps {
  /** The live page to save to. Absent before the first publish, when the choice is only held. */
  publicId?: string;
  listed: boolean;
  onListedChange: (next: boolean) => void;
  /** Public with no access gate: the only state the server keeps a listing in (exploreListedFilter). */
  eligible: boolean;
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
  eligible,
  isOwner,
  disabled = false,
  testIdPrefix = 'explore-listing',
}: ExploreListingToggleProps) {
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const { available: exploreAvailable } = useExploreEnabled();

  // A held choice must not re-arm itself if the page is widened again later. A saved listing is the
  // parent's to clear, once its visibility or gate write has succeeded (the server clears it then).
  useEffect(() => {
    if (!publicId && !eligible && listed) onListedChange(false);
  }, [publicId, eligible, listed, onListedChange]);

  // With Explore switched off there is no listing to offer (admins excepted); stored ones are kept.
  if (!exploreAvailable) return null;

  const blockedForNonOwner = !isOwner && !listed;
  const helper = !eligible
    ? EXPLORE_LISTING_COPY.ineligibleHelper
    : blockedForNonOwner
      ? EXPLORE_LISTING_COPY.ownerOnlyHelper
      : EXPLORE_LISTING_COPY.helper;

  const onToggle = async (next: boolean) => {
    if (saving) return;
    onListedChange(next);
    if (!publicId) return;
    setSaving(true);
    try {
      await updatePublishedListedInExplore(publicId, next);
      toast.success(next ? EXPLORE_LISTING_COPY.listedToast : EXPLORE_LISTING_COPY.removedToast);
      void queryClient.invalidateQueries({ queryKey: ['artifact-library'] });
    } catch (err) {
      onListedChange(!next);
      toast.error(failureMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormControl
      orientation="horizontal"
      sx={{
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: 1,
        ...(eligible && !blockedForNonOwner ? {} : { opacity: 0.55 }),
      }}
      data-testid={`${testIdPrefix}-control`}
    >
      {/* flex: 1 + minWidth: 0 here and flexShrink: 0 on the Switch keep the long helper from squeezing
          the switch on narrow screens, as in DiscoverableToggle. */}
      <Box
        sx={{ display: 'flex', alignItems: 'center', gap: 1, flex: 1, minWidth: 0 }}
        data-testid={`${testIdPrefix}-text`}
      >
        <ExploreOutlinedIcon fontSize="small" />
        <Box>
          <FormLabel sx={{ mb: 0 }}>{EXPLORE_LISTING_COPY.label}</FormLabel>
          {/* FormHelperText so it lands in the switch's aria-describedby. */}
          <FormHelperText sx={{ color: 'text.tertiary' }} data-testid={`${testIdPrefix}-helper`}>
            {helper}
          </FormHelperText>
        </Box>
      </Box>
      <Switch
        checked={listed && eligible}
        disabled={disabled || saving || !eligible || blockedForNonOwner}
        sx={{ flexShrink: 0 }}
        data-testid={`${testIdPrefix}-switch`}
        onChange={e => void onToggle(e.target.checked)}
        // On the INPUT slot, not the root, so a test can read `.checked`.
        slotProps={{ input: { 'data-testid': `${testIdPrefix}-toggle` } }}
      />
    </FormControl>
  );
}

export default ExploreListingToggle;
