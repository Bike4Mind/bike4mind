import { User } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the case-insensitive `{ previousEmails: 1 }` index on users, which serves the data subject
 * lookup of accounts holding an address (packages/server-utils/src/dataSubject/accountSubject.ts).
 * Built directly rather than via createIndexes so this migration builds no other pending user index.
 */
const migration: MigrationFile = {
  id: 20261207025338,
  name: 'ensure user previous emails index',
  rerunSafe: 'createIndex is a no-op when the same index already exists.',

  up: async () => {
    await User.collection.createIndex(
      { previousEmails: 1 },
      { name: 'user_previousEmails_ci', collation: { locale: 'en', strength: 2 }, sparse: true }
    );
  },

  down: async () => {
    // Indexes are additive; dropping this one would put the data subject lookup on a collection scan.
  },
};

export default migration;
