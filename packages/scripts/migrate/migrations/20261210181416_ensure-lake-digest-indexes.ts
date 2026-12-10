import { LakeDigestClaim, LakeDigestSubscription } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the LakeDigestSubscription and LakeDigestClaim indexes exist: the unique (userId, dataLakeId)
 * and (userId, periodKey) keys, the per-lake and per-user lookups and the claim TTL. Migration rather
 * than autoIndex because autoIndex builds are fire-and-forget, so a failed unique build would go
 * unreported.
 */
const migration: MigrationFile = {
  id: 20261210181416,
  name: 'ensure-lake-digest-indexes',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist.',

  up: async () => {
    await LakeDigestSubscription.createIndexes();
    await LakeDigestClaim.createIndexes();
  },

  down: async () => {
    // Additive; dropping the unique indexes would let a repeated subscribe or claim duplicate rows.
  },
};

export default migration;
