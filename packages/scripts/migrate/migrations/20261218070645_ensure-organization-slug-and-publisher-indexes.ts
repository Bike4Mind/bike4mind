import { Organization } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Build the official-publishing indexes on organizations (see OrganizationModel): the unique partial
 * feed address, and the publisher list that keeps the account-erasure `$or` index-unioned.
 *
 * Builds only these two, not Organization.createIndexes(), so it never starts an unrelated build.
 * Names and options must match the schema declarations exactly, or createIndex raises a conflict.
 */
const migration: MigrationFile = {
  id: 20261218070645,
  name: 'ensure organization slug and publisher indexes',
  rerunSafe: 'createIndex is a no-op when an identical index already exists, so a rerun builds only what is missing.',

  up: async () => {
    await Organization.collection.createIndex(
      { slug: 1 },
      { name: 'organization_slug_unique', unique: true, partialFilterExpression: { slug: { $type: 'string' } } }
    );
    await Organization.collection.createIndex({ publisherUserIds: 1 });
  },

  // Indexes are additive; removing one is a deliberate forward migration.
  down: async () => {},
};

export default migration;
