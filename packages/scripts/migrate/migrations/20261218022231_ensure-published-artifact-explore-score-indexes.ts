import { PublishedArtifact } from '@bike4mind/database';
import { type MigrationFile } from './index';

const PERIODS = ['day', 'week', 'month'] as const;

/**
 * Ensure the partial indexes behind Explore's Trending tab, one per period. They cover only listed
 * rows, so the builds are small. Keys, names and options must stay in sync with PublishedArtifactModel.
 */
const migration: MigrationFile = {
  id: 20261218022231,
  name: 'ensure published artifact explore score indexes',
  rerunSafe: 'createIndex is a no-op when an identical index already exists.',

  up: async () => {
    for (const period of PERIODS) {
      await PublishedArtifact.collection.createIndex(
        { [`exploreStats.${period}.score`]: -1, publishedAt: -1, publicId: 1 },
        {
          name: `exploreStats.${period}.score_-1_publishedAt_-1_publicId_1`,
          partialFilterExpression: { listedInExplore: true, visibility: 'public', deletedAt: null },
        }
      );
    }
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
