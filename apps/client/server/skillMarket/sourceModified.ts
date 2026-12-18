import { SkillListingVersion, skillRepository } from '@bike4mind/database';
import type { ISkill, ISkillListing } from '@bike4mind/common';
import { skillContentHash } from '@bike4mind/server-utils/skillMarket/market';

/**
 * Whether the author's source skill differs from the version their base points at. Undefined when it
 * cannot be told (no source, no base, or either is gone).
 */
export async function isSourceModified(listing: ISkillListing, loadedSource?: ISkill | null) {
  const baseId = listing.authorBaseVersionId ?? listing.currentApprovedVersionId;
  if (!listing.sourceSkillId || !baseId) return undefined;
  const [source, base] = await Promise.all([
    loadedSource ?? skillRepository.findById(listing.sourceSkillId),
    SkillListingVersion.findById(baseId).select('contentHash'),
  ]);
  if (!source || source.deletedAt || !base) return undefined;
  return skillContentHash(source) !== base.contentHash;
}
