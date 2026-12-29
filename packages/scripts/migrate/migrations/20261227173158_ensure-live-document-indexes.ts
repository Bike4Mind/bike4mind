import { LiveDocumentModel, LiveDocumentRoleModel } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Build the indexes for documents an organization owns before the first write. Saving a role is an upsert,
 * so it relies on its unique index to settle concurrent writes.
 */
const migration: MigrationFile = {
  id: 20261227173158,
  name: 'ensure live document indexes',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist.',

  up: async () => {
    await LiveDocumentModel.createIndexes();
    await LiveDocumentRoleModel.createIndexes();
  },

  down: async () => {
    // Indexes are additive; dropping these would allow two roles for one person on one document.
  },
};

export default migration;
