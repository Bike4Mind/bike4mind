import { useMemo, useState } from 'react';
import { useGearsStatus, type GearKey } from '@client/app/hooks/useGearsStatus';
import { isGettingStarted } from '@client/lib/gears/tabs';
import { useFeatureEnabled } from '@client/app/hooks/useFeatureEnabled';
import { useAdminSettingsCache } from '@client/app/hooks/useAdminSettingsCache';
import { useUser } from '@client/app/contexts/UserContext';
import { isBrandNewAccount } from '@client/app/utils/onboarding';

/**
 * The gears this deployment offers. A gear whose feature is switched off is
 * dropped, since it would dead-end on gated endpoints - and the sidenav marker
 * reads from here too, so it never points at a card the page will not show.
 * `promotionKey` is the Gears page's `?gear=` landing (see useGearsStatus).
 */
export function useVisibleGears(promotionKey?: string) {
  const query = useGearsStatus(promotionKey);
  const { isFeatureEnabled } = useFeatureEnabled();
  const { isFeatureEnabled: isAdminFeatureEnabled } = useAdminSettingsCache();

  // Memoised so consumers can keep `gears` in effect dependencies without re-running on every render.
  const gears = useMemo(() => {
    const visible = (key: GearKey) => {
      if (key === 'agents') return isFeatureEnabled('enableAgents');
      if (key === 'datalakes') return isAdminFeatureEnabled('EnableDataLakes');
      if (key === 'hearth') return isFeatureEnabled('enableHearth');
      if (key === 'research') return isFeatureEnabled('enableResearchMode');
      return true;
    };
    return (query.data?.gears ?? []).filter(g => visible(g.key));
  }, [query.data, isFeatureEnabled, isAdminFeatureEnabled]);

  return { ...query, gears };
}

/** How long an account counts as new for the sidenav's Start here tag. */
export const START_HERE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * What the sidenav's Gears row should flag.
 *
 * - `startHere`: the account is under 30 days old, or its balance is 0 or below,
 *   and a Getting Started gear is still undone. Unlocked or already paid both
 *   count as done, so deleting your only project does not bring the tag back.
 *   The age cap is what keeps it from becoming permanent for someone who never
 *   publishes an artifact, and from appearing at once for every existing user
 *   when it ships. A broke account skips the cap: unclaimed gears are its only
 *   free way back to a usable balance.
 * - `startHereCredits`: what those undone Getting Started gears pay between
 *   them, so the tag can show the reward before the page is opened. Zero
 *   whenever `startHere` is off.
 * - `claimableCount`: how many rewards are waiting to be taken.
 *
 * All are empty while the status loads, so nothing flickers in and out.
 */
export function useGearsNavSignal(): { startHere: boolean; startHereCredits: number; claimableCount: number } {
  const { gears } = useVisibleGears();
  const createdAt = useUser(s => s.currentUser?.createdAt);
  const balance = useUser(s => s.currentUser?.currentCredits);
  // Read once per mount: render must stay pure, and a 30-day window has no
  // need to tick while the app is open.
  const [now] = useState(() => Date.now());
  const outOfCredits = typeof balance === 'number' && balance <= 0;
  const undone =
    outOfCredits || isBrandNewAccount(createdAt, now, START_HERE_WINDOW_MS)
      ? gears.filter(g => isGettingStarted(g) && !g.unlocked && !g.claimed)
      : [];
  return {
    startHere: undone.length > 0,
    startHereCredits: undone.reduce((sum, g) => sum + g.credits, 0),
    claimableCount: gears.filter(g => g.claimable).length,
  };
}

export type GearsMenuDot = 'claim' | 'start' | null;

/**
 * The dot on the phone header's menu button, which stands in for the Gears
 * row's tag while the sidenav is closed behind it. Same precedence as the tag: a
 * reward to claim wins over Start here.
 */
export const gearsMenuDot = ({
  startHere,
  claimableCount,
}: Pick<ReturnType<typeof useGearsNavSignal>, 'startHere' | 'claimableCount'>): GearsMenuDot =>
  claimableCount > 0 ? 'claim' : startHere ? 'start' : null;
