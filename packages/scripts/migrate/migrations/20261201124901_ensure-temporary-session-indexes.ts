import { Session } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the two partial temporary-session indexes on sessions: the cleanup sweep's
 * `retentionMode_1_createdAt_1_temporary` (sessionRepository.findExpiredTemporarySessionIds) and the
 * admin panel's `userId_1_surface_1_createdAt_-1_temporary` (findLatestTemporaryByUserAndSurface).
 * Built here rather than left to autoIndex for the reason 20260921235986_ensure-stale-voice-hold-index gives.
 */
const migration: MigrationFile = {
  id: 20261201124901,
  name: 'ensure temporary session indexes',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist.',

  up: async () => {
    await Session.createIndexes();
  },

  down: async () => {
    // Additive; dropping them would put the cleanup sweep and the panel lookup on a collection scan.
  },
};

export default migration;
