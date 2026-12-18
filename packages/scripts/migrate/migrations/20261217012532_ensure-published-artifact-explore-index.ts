import { PublishedArtifact } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the partial index behind the Explore listing. It covers only listed rows, and none exist
 * before this ships, so the build is small. Builds only this index, so an unrelated index conflict
 * cannot fail it. Key, name and options must stay in sync with PublishedArtifactModel.
 */
const migration: MigrationFile = {
  id: 20261217012532,
  name: 'ensure published artifact explore index',
  rerunSafe: 'createIndex is a no-op when an identical index already exists.',

  up: async () => {
    await PublishedArtifact.collection.createIndex(
      { listedInExplore: 1, publishedAt: -1, publicId: 1 },
      {
        name: 'listedInExplore_1_publishedAt_-1_publicId_1',
        partialFilterExpression: { listedInExplore: true, visibility: 'public', deletedAt: null },
      }
    );
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
