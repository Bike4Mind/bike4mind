import {
  EmailSendAttempt,
  GearPromotion,
  GearPromotionCampaign,
  GearPromotionEarning,
  VoiceCall,
} from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Build the gear promotion indexes, and the finished-voice-call ones its voice action reads. The unique ones carry correctness: `key` keeps two promotions
 * from sharing the slug a campaign link carries, and the campaign and per-person earnings rows
 * are one per campaign and one per (campaign, person), and a voice call is recorded once per call.
 *
 * Migration rather than autoIndex, as in 20260902000000_ensure-quest-retrieval-index: autoIndex
 * builds are fire-and-forget and fail silently. The gear and voice-call collections are new, so their
 * builds are immediate. EmailSendAttempt gains `{ jobId, recipientId }` for the promotion recipient
 * check; createIndexes leaves its existing indexes as they are.
 */
const migration: MigrationFile = {
  id: 20261218112852,
  name: 'ensure-gear-promotion-indexes',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist.',

  up: async () => {
    await Promise.all([
      GearPromotion.createIndexes(),
      GearPromotionCampaign.createIndexes(),
      GearPromotionEarning.createIndexes(),
      VoiceCall.createIndexes(),
      EmailSendAttempt.createIndexes(),
    ]);
  },

  down: async () => {
    // Indexes are additive; dropping the unique ones would allow duplicate keys and earnings rows.
  },
};

export default migration;
