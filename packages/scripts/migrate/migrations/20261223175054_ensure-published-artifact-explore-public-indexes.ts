import { PublishedArtifact } from '@bike4mind/database';
import { type MigrationFile } from './index';

const OPTIONS = {
  partialFilterExpression: {
    exploreAudience: 'everyone',
    listedInExplore: true,
    visibility: 'public',
    deletedAt: null,
  },
};

/**
 * Ensure the partial indexes behind Explore's signed-out listing: newest first, and Trending for each
 * period. They cover only pages shown to everyone, so the builds are small. Keys, names and options must
 * stay in sync with PublishedArtifactModel.
 */
const migration: MigrationFile = {
  id: 20261223175054,
  name: 'ensure published artifact explore public indexes',
  rerunSafe: 'createIndex is a no-op when an identical index already exists.',

  up: async () => {
    await PublishedArtifact.collection.createIndex(
      { exploreAudience: 1, publishedAt: -1, publicId: 1 },
      { ...OPTIONS, name: 'exploreAudience_1_publishedAt_-1_publicId_1' }
    );
    for (const period of ['day', 'week', 'month'] as const) {
      await PublishedArtifact.collection.createIndex(
        { exploreAudience: 1, [`exploreStats.${period}.score`]: -1, publishedAt: -1, publicId: 1 },
        { ...OPTIONS, name: `exploreAudience_1_exploreStats.${period}.score_-1_publishedAt_-1_publicId_1` }
      );
    }
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
