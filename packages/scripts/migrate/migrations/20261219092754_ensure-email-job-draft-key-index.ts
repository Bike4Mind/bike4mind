import { EmailJob } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the unique partial `draft_key_unique` index exists on email jobs.
 *
 * POST /api/admin/email/jobs dedupes creates from one campaign form on `draftKey`; the find-then-create
 * is only safe against two concurrent requests when this unique index exists before the first write, so
 * it is built here rather than left to a fire-and-forget autoIndex build.
 */
const migration: MigrationFile = {
  id: 20261219092754,
  name: 'ensure email job draft key index',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist.',

  up: async () => {
    await EmailJob.createIndexes();
  },

  down: async () => {
    // Indexes are additive; dropping this one would let a repeated create make a duplicate campaign.
  },
};

export default migration;
