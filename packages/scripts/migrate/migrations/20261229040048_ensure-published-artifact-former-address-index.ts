import { PublishedArtifact } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the index behind former-address lookups. It only covers pages converted into official posts, of which none
 * exist before this ships. Key, name and options must stay in sync with the declaration in PublishedArtifactModel.
 */
const migration: MigrationFile = {
  id: 20261229040048,
  name: 'ensure published artifact former address index',
  rerunSafe: 'createIndex is a no-op when an identical index exists, and nothing else is written.',

  up: async () => {
    await PublishedArtifact.collection.createIndex(
      { 'previousAddresses.scopeId': 1, 'previousAddresses.slug': 1, 'previousAddresses.tier': 1 },
      {
        name: 'previousAddresses.scopeId_1_previousAddresses.slug_1_previousAddresses.tier_1',
        partialFilterExpression: { 'previousAddresses.slug': { $type: 'string' } },
      }
    );
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
