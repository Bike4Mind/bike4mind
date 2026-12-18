import { Session } from '@bike4mind/database';
import { ADMIN_ASSISTANT_SURFACE } from '@bike4mind/common';
import { type MigrationFile } from './index';

/**
 * Admin assistant sessions are always temporary (resolveSessionRetentionMode). Marks the ones created
 * before that rule, so they leave personal notebook lists and fall to the 30-day cleanup.
 *
 * Raw driver: `retentionMode` is immutable on the model, so a Mongoose update would drop the $set.
 * Soft-deleted rows are included so the cleanup job also purges their quests and files.
 */
const migration: MigrationFile = {
  id: 20261201124904,
  name: 'backfill admin assistant sessions temporary',
  rerunSafe: 'It only sets retentionMode where it is not already temporary, so a rerun finds nothing left to change.',

  up: async () => {
    // update-validators-off: sets one enum value the schema declares
    await Session.collection.updateMany(
      { surface: ADMIN_ASSISTANT_SURFACE, retentionMode: { $ne: 'temporary' } },
      { $set: { retentionMode: 'temporary' } }
    );
  },

  // Not reversed: a temporary admin session must never reappear in a personal notebook list.
  down: async () => {},
};

export default migration;
