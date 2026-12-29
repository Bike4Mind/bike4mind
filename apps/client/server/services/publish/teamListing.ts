import type { PublishScopeTier, PublishVisibility } from '@bike4mind/common';
import { isExploreOpenTo } from './exploreAccess';

type PageAudience = { tier: PublishScopeTier | string; visibility?: PublishVisibility | string };

/** A page published into an organization and shared with its members: the only kind `listedForTeam` applies to. */
export function isTeamPage(page: PageAudience): boolean {
  return page.tier === 'organization' && page.visibility === 'organization';
}

/**
 * What a publish or a visibility change sets for `listedForTeam`. A page that becomes a Team page is shown
 * to the team when its owner made the change; a page that stays one keeps the owner's choice; any other
 * page is not listed. While Explore is closed to the owner they have no switch to turn it off with, so
 * nothing is listed for them.
 */
export async function teamListingAfterChange(change: {
  before: PageAudience | null | undefined;
  after: PageAudience;
  ownerId: string;
  actor: { id: string; isAdmin?: boolean };
}): Promise<{ listedForTeam?: boolean }> {
  const { before, after, ownerId, actor } = change;
  if (!isTeamPage(after)) return { listedForTeam: false };
  if (before && isTeamPage(before)) return {};
  return { listedForTeam: ownerId === String(actor.id) && (await isExploreOpenTo(actor)) };
}
