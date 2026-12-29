import { EmailJob, EmailTemplate } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the unique partial `newsletter_issue_unique` index exists on email jobs and email templates.
 *
 * Saving a newsletter issue finds its template and campaign by issue id and creates them when missing; two
 * concurrent first saves are only safe when both indexes exist before the first write, so they are built
 * here rather than left to a fire-and-forget autoIndex build.
 */
const migration: MigrationFile = {
  id: 20261222124417,
  name: 'ensure newsletter issue indexes',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist.',

  up: async () => {
    await EmailTemplate.createIndexes();
    await EmailJob.createIndexes();
  },

  down: async () => {
    // Indexes are additive; dropping these would let one newsletter issue get two templates or campaigns.
  },
};

export default migration;
