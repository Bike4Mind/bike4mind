import { UserApiKey } from '@bike4mind/database';
import { type MigrationFile } from './index';

// Builds the partial (explicitScopeOnly, expiresAt) index the daily MCP key expiry reminder reads.
// autoIndex is off in deployed environments, so the schema declaration alone never builds it.
const migration: MigrationFile = {
  id: 20261203042556,
  name: 'ensure userapikey expiry reminder index',
  rerunSafe: 'createIndexes skips indexes that already exist, so a rerun only builds what is missing.',

  up: async () => {
    await UserApiKey.createIndexes();
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
