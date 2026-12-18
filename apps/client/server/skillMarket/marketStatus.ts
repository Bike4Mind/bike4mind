import { SkillListing } from '@bike4mind/database/models/ai/SkillListingModel';
import type { ISkill, ISkillMarketStatus } from '@bike4mind/common';
import { skillContentHash } from '@bike4mind/server-utils/skillMarket/market';

/**
 * Attach `marketStatus` to every imported skill in a page: stale when its listing has a newer
 * approved version, delisted / removed / hidden when the listing was taken down / withdrawn / hidden by reports, and
 * `locallyModified` when the importer edited the copy. One batched listing lookup per page (no N+1).
 */
export async function attachMarketStatus<T extends ISkill>(
  skills: T[]
): Promise<Array<T & { marketStatus?: ISkillMarketStatus }>> {
  const listingIds = [...new Set(skills.flatMap(s => (s.importedFrom ? [s.importedFrom.listingId] : [])))];
  if (listingIds.length === 0) return skills;

  const listings = await SkillListing.find({ _id: { $in: listingIds } })
    .select('status currentVersion deletedAt hiddenByReports')
    .lean();
  const byId = new Map(listings.map(l => [String(l._id), l]));

  return skills.map(skill => {
    const from = skill.importedFrom;
    if (!from) return skill;
    const listing = byId.get(from.listingId);
    const locallyModified = skillContentHash(skill) !== from.contentHash;
    let state: ISkillMarketStatus['state'] = 'current';
    if (!listing || listing.deletedAt || listing.status === 'withdrawn') state = 'removed';
    else if (listing.status === 'delisted') state = 'delisted';
    // A report-hidden listing can't be imported from until a moderator decides, so don't offer the update yet.
    else if (listing.hiddenByReports) state = 'hidden';
    else if ((listing.currentVersion ?? 0) > from.version) state = 'stale';
    return {
      ...skill,
      marketStatus: {
        state,
        importedVersion: from.version,
        ...(listing?.currentVersion ? { latestVersion: listing.currentVersion } : {}),
        locallyModified,
      },
    };
  });
}
