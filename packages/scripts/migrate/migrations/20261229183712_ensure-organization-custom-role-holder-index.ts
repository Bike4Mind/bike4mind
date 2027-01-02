import { Organization } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the index behind the custom roles' holder lists. Built here because autoIndex is off in deployed envs, and
 * the role and account-erasure `$or` queries index-union only when every arm is indexed. Must stay in sync with
 * OrganizationModel. No backfill: missing custom roles read as none.
 */
const migration: MigrationFile = {
  id: 20261229183712,
  name: 'ensure organization custom role holder index',
  rerunSafe: 'createIndex is a no-op when an identical index exists, and nothing else is written.',

  up: async () => {
    await Organization.collection.createIndex({ 'customRoles.memberUserIds': 1 });
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
