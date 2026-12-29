import type { ExploreReactionCounts, ExploreReactionType } from '@bike4mind/common';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { PublishedArtifactReaction } from '@bike4mind/database/models/content/PublishedArtifactReactionModel';
import { exploreListedFilter, teamListedFilter } from '@bike4mind/database/models/content/exploreListedFilter';
import { organizationMemberIds } from './publicationControl';
import { loadLiveOwner } from './loadLiveOwner';

export type ExploreReactionState = { reactionCounts: ExploreReactionCounts; myReactions: ExploreReactionType[] };

export type ExploreReactionResult =
  ({ status: 'ok' } & ExploreReactionState) | { status: 'not_found' } | { status: 'own_page' };

const ZERO: ExploreReactionCounts = { hot: 0, useful: 0, beautiful: 0, mindblown: 0 };

async function stateFor(publicId: string, userId: string): Promise<ExploreReactionState> {
  const [page, mine] = await Promise.all([
    PublishedArtifact.findOne({ publicId })
      .select('reactionCounts')
      .lean<{ reactionCounts?: ExploreReactionCounts } | null>(),
    PublishedArtifactReaction.find({ publicId, userId }).select('type').lean<Array<{ type: ExploreReactionType }>>(),
  ]);
  return {
    reactionCounts: { ...ZERO, ...page?.reactionCounts },
    myReactions: mine.map(reaction => reaction.type).sort(),
  };
}

/**
 * Give a reaction to a page listed in Explore, or listed for the caller's own team. Idempotent: a repeat
 * adds nothing. Owners cannot react to their own pages; a page that is not listed, or whose owner is not
 * live, is not found.
 */
export async function addExploreReaction(input: {
  publicId: string;
  userId: string;
  type: ExploreReactionType;
  /** viewerTeamId's answer for the caller. */
  teamId: string | null;
}): Promise<ExploreReactionResult> {
  const { publicId, userId, type, teamId } = input;
  const listed = [
    exploreListedFilter(),
    ...(teamId ? [teamListedFilter(teamId, await organizationMemberIds(teamId))] : []),
  ];
  const page = await PublishedArtifact.findOne({ publicId, $or: listed })
    .select('ownerId')
    .lean<{ ownerId: string } | null>();
  if (!page || !(await loadLiveOwner(page.ownerId))) return { status: 'not_found' };
  if (page.ownerId === userId) return { status: 'own_page' };

  try {
    await PublishedArtifactReaction.create({ publicId, userId, type });
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    return { status: 'ok', ...(await stateFor(publicId, userId)) };
  }
  // Not one transaction with the insert: a take-back racing this can leave the total one high, which
  // runExploreScores corrects from the rows within 15 minutes.
  await PublishedArtifact.updateOne(
    { publicId },
    { $inc: { [`reactionCounts.${type}`]: 1 } },
    { runValidators: true, timestamps: false }
  );
  return { status: 'ok', ...(await stateFor(publicId, userId)) };
}

/** Take back a reaction. Allowed whatever the page's state now, and idempotent. */
export async function removeExploreReaction(input: {
  publicId: string;
  userId: string;
  type: ExploreReactionType;
}): Promise<ExploreReactionResult> {
  const { publicId, userId, type } = input;
  const { deletedCount } = await PublishedArtifactReaction.deleteOne({ publicId, userId, type });
  if (deletedCount > 0) {
    // Floored at zero: runExploreScores rewrites the totals from the rows, so a missed increment
    // must not leave a negative count meanwhile.
    const field = `$reactionCounts.${type}`;
    // update-validators-off: an aggregation-pipeline update, which Mongoose cannot validate; the $max floors it
    await PublishedArtifact.updateOne(
      { publicId },
      [{ $set: { [`reactionCounts.${type}`]: { $max: [0, { $subtract: [{ $ifNull: [field, 0] }, 1] }] } } }],
      { updatePipeline: true, timestamps: false }
    );
  }
  return { status: 'ok', ...(await stateFor(publicId, userId)) };
}
