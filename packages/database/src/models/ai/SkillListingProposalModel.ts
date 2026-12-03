import '../../registerMongoosePlugins';
import mongoose, { Document, Model, Schema, model } from 'mongoose';
import type { ISkillListingProposal } from '@bike4mind/common';
import { skillSnapshotDefinition } from './SkillListingVersionModel';

/**
 * An audience member's edited copy of a listing, offered to its maintainers as a new version. The
 * snapshot is frozen at propose time, so later edits to the proposer's copy change nothing under
 * review. At most one proposal per (listing, proposer) is open at a time.
 */
export interface ISkillListingProposalDocument extends Omit<ISkillListingProposal, 'id'>, Document {
  id: string;
}

const SkillListingProposalSchema = new Schema<ISkillListingProposalDocument>(
  {
    listingId: { type: String, required: true },
    proposerUserId: { type: String, required: true },
    skillId: { type: String, required: true },
    baseVersionId: { type: String, required: true },
    snapshot: skillSnapshotDefinition,
    contentHash: { type: String, required: true },
    note: { type: String, maxlength: 2000 },
    status: {
      type: String,
      required: true,
      enum: ['open', 'accepted', 'declined', 'withdrawn', 'closed'],
      default: 'open',
    },
    decidedByUserId: { type: String },
    decidedAt: { type: Date },
    decisionNote: { type: String, maxlength: 2000 },
    resultVersionId: { type: String },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

SkillListingProposalSchema.index(
  { listingId: 1, proposerUserId: 1 },
  { unique: true, partialFilterExpression: { status: 'open' } }
);
SkillListingProposalSchema.index({ listingId: 1, status: 1, createdAt: -1 });
SkillListingProposalSchema.index({ proposerUserId: 1, createdAt: -1 });

export const SkillListingProposal: Model<ISkillListingProposalDocument> =
  (mongoose.models.SkillListingProposal as Model<ISkillListingProposalDocument>) ??
  model<ISkillListingProposalDocument>('SkillListingProposal', SkillListingProposalSchema);

export default SkillListingProposal;
