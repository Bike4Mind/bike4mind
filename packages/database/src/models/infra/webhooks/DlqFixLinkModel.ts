import '../../../registerMongoosePlugins';
import mongoose from 'mongoose';

export type DlqFixCheckStatus = 'verified' | 'unverified';

/** A fix PR an admin attached to one recorded dead-letter failure signature. */
export interface IDlqFixLink {
  /** The source queue name, as DlqFailure.queueLabel stores it. */
  queueLabel: string;
  signature: string;
  /** `owner/name` on github.com. */
  repository: string;
  pullNumber: number;
  attachedBy: string;
  attachedAt: Date;
  /** The last ancestry check, against the commit the consumer ran at that time. */
  check?: { runningCommit: string; status: DlqFixCheckStatus; mergeCommit?: string; checkedAt: Date };
}

const DlqFixLinkSchema = new mongoose.Schema<IDlqFixLink>({
  queueLabel: { type: String, required: true },
  signature: { type: String, required: true },
  repository: { type: String, required: true },
  pullNumber: { type: Number, required: true },
  attachedBy: { type: String, required: true },
  attachedAt: { type: Date, required: true },
  check: {
    type: new mongoose.Schema(
      {
        runningCommit: { type: String, required: true },
        status: { type: String, enum: ['verified', 'unverified'], required: true },
        mergeCommit: { type: String },
        checkedAt: { type: Date, required: true },
      },
      { _id: false }
    ),
  },
});

DlqFixLinkSchema.index({ queueLabel: 1, signature: 1 }, { unique: true });
// Failure records live 15 days; a fix link only matters while its failures can still be replayed.
DlqFixLinkSchema.index({ attachedAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

export const DlqFixLinkModel =
  (mongoose.models['DlqFixLink'] as mongoose.Model<IDlqFixLink> | undefined) ||
  mongoose.model<IDlqFixLink>('DlqFixLink', DlqFixLinkSchema);

export const dlqFixLinkRepository = {
  /** Returns the PR this replaced, or null for a first link. */
  async attach(link: Omit<IDlqFixLink, 'check'>): Promise<Pick<IDlqFixLink, 'repository' | 'pullNumber'> | null> {
    const previous = await DlqFixLinkModel.findOneAndUpdate(
      { queueLabel: link.queueLabel, signature: link.signature },
      { $set: link, $unset: { check: 1 } },
      { upsert: true, runValidators: true, returnDocument: 'before', projection: { repository: 1, pullNumber: 1 } }
    )
      .lean()
      .exec();
    return previous ? { repository: previous.repository, pullNumber: previous.pullNumber } : null;
  },

  async find(queueLabel: string, signature: string): Promise<IDlqFixLink | null> {
    return DlqFixLinkModel.findOne({ queueLabel, signature }).lean().exec();
  },

  /** Records a check only if the link still names the PR that was checked. */
  async recordCheck(
    link: Pick<IDlqFixLink, 'queueLabel' | 'signature' | 'repository' | 'pullNumber'>,
    check: NonNullable<IDlqFixLink['check']>
  ): Promise<void> {
    await DlqFixLinkModel.updateOne(
      {
        queueLabel: link.queueLabel,
        signature: link.signature,
        repository: link.repository,
        pullNumber: link.pullNumber,
      },
      { $set: { check } },
      { runValidators: true }
    );
  },
};

export default DlqFixLinkModel;
