import { PublishedArtifact } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the partial index behind Explore's team listing, newest first. It covers only pages listed for a
 * team, so the build is small. Key, name and options must stay in sync with PublishedArtifactModel.
 */
const migration: MigrationFile = {
  id: 20261228042921,
  name: 'ensure published artifact team explore index',
  rerunSafe: 'createIndex is a no-op when an identical index already exists.',

  up: async () => {
    await PublishedArtifact.collection.createIndex(
      { scopeId: 1, publishedAt: -1, publicId: 1 },
      {
        partialFilterExpression: { listedForTeam: true, visibility: 'organization', deletedAt: null },
        name: 'scopeId_1_publishedAt_-1_publicId_1',
      }
    );
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
