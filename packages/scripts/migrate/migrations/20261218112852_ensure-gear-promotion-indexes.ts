import { GearPromotion } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Build the gear_promotions indexes, the unique `key` index above all: it is what keeps two
 * promotions from sharing the slug a campaign link carries.
 *
 * Migration rather than autoIndex, as in 20260902000000_ensure-quest-retrieval-index: autoIndex
 * builds are fire-and-forget and fail silently. The collection is new, so the build is immediate.
 */
const migration: MigrationFile = {
  id: 20261218112852,
  name: 'ensure-gear-promotion-indexes',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist.',

  up: async () => {
    await GearPromotion.createIndexes();
  },

  down: async () => {
    // Indexes are additive; dropping the unique key index would allow duplicate promotion keys.
  },
};

export default migration;
