import { TorExitListModel } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the unique `source` index exists on the Tor exit list, so concurrent first refreshes cannot
 * store the list twice. The refresh job connects with autoIndex off, so nothing else builds it.
 */
const migration: MigrationFile = {
  id: 20261227015838,
  name: 'ensure tor exit list index',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist.',

  up: async () => {
    await TorExitListModel.createIndexes();
  },

  down: async () => {
    // The index is additive; dropping it would let two refreshes store two lists.
  },
};

export default migration;
