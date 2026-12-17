import { Artifact } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Build the owner-library sort indexes on artifacts (see ArtifactModel): artifactService.list pages a
 * user's artifacts by updatedAt or createdAt with an _id tiebreak, in the database. Without them the
 * planner sorts every artifact the user has in memory for each page.
 *
 * Builds only these two, not Artifact.createIndexes(), for the reason given in
 * 20260921235993_ensure-artifact-owned-keyset-index.
 */
const OWNER_SORT_INDEXES = [
  { userId: 1, deletedAt: 1, updatedAt: -1, _id: -1 },
  { userId: 1, deletedAt: 1, createdAt: -1, _id: -1 },
] as const;

const migration: MigrationFile = {
  id: 20261214131837,
  name: 'ensure artifact owner sort indexes',
  rerunSafe: 'createIndex is a no-op when an identical index already exists, so a rerun builds only what is missing.',

  up: async () => {
    for (const key of OWNER_SORT_INDEXES) {
      await Artifact.collection.createIndex({ ...key });
    }
  },

  // Indexes are additive; removing one is a deliberate forward migration.
  down: async () => {},
};

export default migration;
