import { Quest } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Build the `sessionId_status_type` index on quests (see QuestModel). The `logged_in_users` email
 * audience asks, for a batch of sessions, which ones hold a finished, non-failed quest
 * (Quest.distinct('sessionId', { sessionId: { $in }, status: 'done', type: { $ne: 'error' } })).
 * The existing sessionId indexes make Mongo fetch every quest in those sessions to check status and
 * type; this one answers it from the index.
 *
 * Builds only this index, not Quest.createIndexes(), so the migration window covers one build.
 */
const migration: MigrationFile = {
  id: 20261218094604,
  name: 'ensure quest session status type index',
  rerunSafe: 'createIndex is a no-op when an identical index already exists, so a rerun builds only what is missing.',

  up: async () => {
    await Quest.collection.createIndex({ sessionId: 1, status: 1, type: 1 }, { name: 'sessionId_status_type' });
  },

  // Indexes are additive; removing one is a deliberate forward migration.
  down: async () => {},
};

export default migration;
