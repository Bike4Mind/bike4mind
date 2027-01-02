import { Organization } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the index behind the Co-owner list. Built here because autoIndex is off in deployed envs, and the role
 * and account-erasure `$or` queries index-union only when every arm is indexed. Must stay in sync with
 * OrganizationModel. No backfill: a missing list reads as empty.
 */
const migration: MigrationFile = {
  id: 20261229181622,
  name: 'ensure organization co-owner index',
  rerunSafe: 'createIndex is a no-op when an identical index exists, and nothing else is written.',

  up: async () => {
    await Organization.collection.createIndex({ coOwnerUserIds: 1 });
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
