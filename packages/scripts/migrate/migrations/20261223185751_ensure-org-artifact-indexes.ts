import { OrgArtifactModel, OrgArtifactRoleModel, OrgArtifactVersionModel } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Build the indexes for artifacts an organization owns before the first write. Saving a role is an upsert and
 * saving a version picks the next number, so both rely on their unique index to settle concurrent writes.
 */
const migration: MigrationFile = {
  id: 20261223185751,
  name: 'ensure org artifact indexes',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist.',

  up: async () => {
    await OrgArtifactModel.createIndexes();
    await OrgArtifactVersionModel.createIndexes();
    await OrgArtifactRoleModel.createIndexes();
  },

  down: async () => {
    // Indexes are additive; dropping these would allow two roles for one person on one artifact.
  },
};

export default migration;
