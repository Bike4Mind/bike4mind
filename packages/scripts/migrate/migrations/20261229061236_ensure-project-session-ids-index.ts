import { Project } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the index that finds the projects a chat is in. Key and name must stay in sync with ProjectModel.
 */
const migration: MigrationFile = {
  id: 20261229061236,
  name: 'ensure project session ids index',
  rerunSafe: 'createIndex is a no-op when an identical index already exists.',

  up: async () => {
    await Project.collection.createIndex({ sessionIds: 1 }, { name: 'sessionIds_1' });
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
