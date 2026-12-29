import { ExploreDailyTotal } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the unique index that keeps signed-out Explore counts to one row per day and metric. The
 * collection is new, so the build is instant. Key, name and options must stay in sync with
 * ExploreDailyTotalModel.
 */
const migration: MigrationFile = {
  id: 20261228132019,
  name: 'ensure explore daily total index',
  rerunSafe: 'createIndex is a no-op when an identical index already exists.',

  up: async () => {
    await ExploreDailyTotal.collection.createIndex({ day: 1, metric: 1 }, { unique: true, name: 'day_1_metric_1' });
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
