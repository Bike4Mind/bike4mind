import '../../../registerMongoosePlugins';
import { model, models, Schema, type Model } from 'mongoose';
import type { EmailWebVersionSnapshot } from '@bike4mind/common';
import { emailWebVersionSnapshotSchema } from '../../../utils/emailWebVersionSnapshotSchema';

type CampaignCandidate = { jobId: string; snapshot: EmailWebVersionSnapshot };

const EmailWebVersionCandidateSchema = new Schema<CampaignCandidate>({
  jobId: { type: String, required: true, index: true },
  snapshot: { type: emailWebVersionSnapshotSchema, required: true, select: false },
});

/** One recipient-neutral, job-owned snapshot for an orchestration whose outcome is undecided. */
export const EmailWebVersionCandidate: Model<CampaignCandidate> =
  (models.EmailWebVersionCandidate as Model<CampaignCandidate> | undefined) ??
  model<CampaignCandidate>('EmailWebVersionCandidate', EmailWebVersionCandidateSchema);
