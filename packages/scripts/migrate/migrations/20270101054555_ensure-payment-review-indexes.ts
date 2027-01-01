import { PaymentReviewModel } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the PaymentReview indexes exist before the webhook and the hourly sync write the collection.
 *
 * The unique `stripeReviewId` index is load-bearing: both writers upsert by it, so without it a
 * redelivered webhook racing the sync could store one review twice. autoIndex builds fail silently,
 * so this does not rely on a cold boot.
 */
const migration: MigrationFile = {
  id: 20270101054555,
  name: 'ensure payment review indexes',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist, and nothing else is written.',

  up: async () => {
    await PaymentReviewModel.createIndexes();
  },

  down: async () => {
    // Indexes are additive; dropping the unique one would let duplicate review records in.
  },
};

export default migration;
