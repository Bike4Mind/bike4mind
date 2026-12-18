import '../../registerMongoosePlugins';
import mongoose, { Schema, model, type Model } from 'mongoose';
import { EXPLORE_REACTION_TYPES, type ExploreReactionType } from '@bike4mind/common';

/**
 * One viewer's reaction of one type to a page listed in Explore. A viewer may give a page several
 * types, each once. The page keeps running totals in `reactionCounts`, which runExploreScores
 * recomputes from these rows, and per-period counts in `exploreStats`.
 */
export interface IPublishedArtifactReaction {
  publicId: string;
  userId: string;
  type: ExploreReactionType;
  createdAt: Date;
}

const PublishedArtifactReactionSchema = new Schema<IPublishedArtifactReaction>(
  {
    publicId: { type: String, required: true },
    userId: { type: String, required: true },
    type: { type: String, required: true, enum: EXPLORE_REACTION_TYPES },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'published_artifact_reactions' }
);

// One reaction of each type per viewer per page; also serves a viewer's reactions to a page.
PublishedArtifactReactionSchema.index({ publicId: 1, userId: 1, type: 1 }, { unique: true });
// runExploreScores groups a page's reactions by type and day from this index alone.
PublishedArtifactReactionSchema.index({ publicId: 1, type: 1, createdAt: 1 });
// A viewer's reactions across the pages of one Explore listing.
PublishedArtifactReactionSchema.index({ userId: 1, publicId: 1 });

export const PublishedArtifactReaction: Model<IPublishedArtifactReaction> =
  (mongoose.models.PublishedArtifactReaction as Model<IPublishedArtifactReaction>) ||
  model<IPublishedArtifactReaction>('PublishedArtifactReaction', PublishedArtifactReactionSchema);
