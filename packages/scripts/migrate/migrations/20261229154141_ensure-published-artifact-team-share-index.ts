import { PublishedArtifact } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the partial index behind the personal pages Explore shows to a team, newest first. It covers only
 * those pages, so the build is small. Key, name and options must stay in sync with PublishedArtifactModel.
 */
const migration: MigrationFile = {
  id: 20261229154141,
  name: 'ensure published artifact team share index',
  rerunSafe: 'createIndex is a no-op when an identical index already exists.',

  up: async () => {
    await PublishedArtifact.collection.createIndex(
      { teamOrganizationId: 1, publishedAt: -1, publicId: 1 },
      {
        partialFilterExpression: { listedForTeam: true, visibility: 'public', deletedAt: null },
        name: 'teamOrganizationId_1_publishedAt_-1_publicId_1',
      }
    );
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
