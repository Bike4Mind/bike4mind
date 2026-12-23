import { EmailAsset } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the email image library indexes exist: unique `sha256` and `key`, and the two list indexes.
 *
 * The upload route dedupes identical bytes on `sha256`; that find-then-create is only safe against two
 * concurrent uploads once the unique index exists, so it is built here rather than left to autoIndex.
 */
const migration: MigrationFile = {
  id: 20261221075651,
  name: 'ensure email asset indexes',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist.',

  up: async () => {
    await EmailAsset.createIndexes();
  },

  down: async () => {
    // Indexes are additive; dropping the unique sha256 index would let concurrent uploads store duplicates.
  },
};

export default migration;
