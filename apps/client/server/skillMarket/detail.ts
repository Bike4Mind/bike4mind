import { SkillListingImport, SkillListingVersion, skillRepository } from '@bike4mind/database';
import { NotFoundError, type ISkillListing, type ISkillListingVersion } from '@bike4mind/common';
import {
  canDelistListing,
  canMaintainListing,
  canRestoreListing,
  canReviewListing,
  canSeeListing,
  isListingAuthor,
  adminAudienceIdsFor,
  audienceIdsFor,
  publicVersionView,
  serializeListing,
  skillContentHash,
  userDisplayNames,
  versionSubmitterId,
  type MarketActor,
} from '@bike4mind/server-utils/skillMarket/market';
import { similarListings } from './search';

/**
 * What a listing page shows a given viewer. Market viewers get only the current APPROVED version;
 * the author and reviewers can also open a listing that is not (or no longer) live, which is how
 * reviewers reach delisted or hidden listings. Anyone else gets a 404 (no existence leak).
 */
export async function buildListingDetail(listing: ISkillListing, actor: MarketActor, token?: string) {
  const [audience, adminAudience] = await Promise.all([audienceIdsFor(actor.id), adminAudienceIdsFor(actor.id)]);
  const listingId = String(listing.id);
  const myImport = await SkillListingImport.findOne({ listingId, userId: actor.id }).lean();
  const visible = canSeeListing(listing, audience, token, Boolean(myImport));
  const isAuthor = isListingAuthor(listing, actor);
  const canModerate = canDelistListing(listing, actor, adminAudience);
  if (!visible && !isAuthor && !canModerate) throw new NotFoundError('Listing not found');

  const [versionDoc, ratingRows] = await Promise.all([
    listing.currentApprovedVersionId ? SkillListingVersion.findById(listing.currentApprovedVersionId) : null,
    SkillListingImport.find({ listingId, stars: { $gte: 1 } })
      .sort({ ratedAt: -1 })
      .limit(20)
      .lean(),
  ]);

  // The importer's copy may have been deleted since; only offer "Update" when it still exists.
  const myCopy = myImport ? await skillRepository.findById(myImport.skillId) : null;
  const copyUsable = Boolean(myCopy && myCopy.userId === actor.id && !myCopy.deletedAt);

  const liveVersion = versionDoc ? (versionDoc.toJSON() as unknown as ISkillListingVersion) : null;
  const liveSubmitterId = liveVersion ? versionSubmitterId(liveVersion, listing.authorUserId) : null;
  const submitterNames =
    liveSubmitterId && liveSubmitterId !== listing.authorUserId
      ? await userDisplayNames([liveSubmitterId])
      : new Map<string, string>();
  const authorBase = listing.authorBaseVersionId ?? listing.currentApprovedVersionId;

  return {
    listing: serializeListing(listing, { privileged: isAuthor || canModerate }),
    version: liveVersion
      ? {
          ...publicVersionView(liveVersion, String(listing.authorUserId)),
          ...(liveSubmitterId && submitterNames.has(liveSubmitterId)
            ? { submittedByName: submitterNames.get(liveSubmitterId) }
            : {}),
        }
      : null,
    // Ratings are shown anonymously as "verified importer" reviews.
    ratings: ratingRows.map(r => ({
      stars: r.stars,
      review: r.review,
      ratedAt: r.ratedAt,
      mine: r.userId === actor.id,
    })),
    myImport: myImport
      ? {
          version: myImport.version,
          stars: myImport.stars,
          review: myImport.review,
          skill: myCopy && copyUsable ? { id: String(myCopy.id), name: myCopy.name } : null,
          locallyModified: Boolean(
            myCopy && copyUsable && myCopy.importedFrom && skillContentHash(myCopy) !== myCopy.importedFrom.contentHash
          ),
        }
      : null,
    viewer: {
      isAuthor,
      canReview: canReviewListing(listing, actor, adminAudience),
      canDelist: canModerate,
      canRestore: listing.status === 'delisted' && canRestoreListing(listing, actor, adminAudience),
      canImport: visible && !isAuthor,
      canRate: visible && !isAuthor && Boolean(myImport),
      canSubmitVersion: !isAuthor && copyUsable && canMaintainListing(actor.id, listing, adminAudience),
      // The live version came from a maintainer and the author's source skill has not caught up with it.
      liveBehindAuthor: Boolean(
        isAuthor &&
        liveSubmitterId &&
        liveSubmitterId !== listing.authorUserId &&
        liveVersion &&
        String(liveVersion.id) !== authorBase
      ),
    },
    similar: visible
      ? await similarListings({ id: listingId, name: listing.name, tags: listing.tags }, actor.id, audience)
      : [],
  };
}
