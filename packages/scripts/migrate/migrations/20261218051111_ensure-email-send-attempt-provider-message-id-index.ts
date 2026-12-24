import { EmailSendAttempt } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Ensure the partial index SES bounce and complaint events look attempts up by. It covers only
 * attempts sent with a provider message id, and none have one before this ships, so the build is
 * small. Builds only this index, so an unrelated index conflict cannot fail it. Key, name and options
 * must stay in sync with EmailSendAttemptModel.
 */
const migration: MigrationFile = {
  id: 20261218051111,
  name: 'ensure email send attempt provider message id index',
  rerunSafe: 'createIndex is a no-op when an identical index already exists.',

  up: async () => {
    await EmailSendAttempt.collection.createIndex(
      { providerMessageId: 1 },
      { name: 'providerMessageId_1', partialFilterExpression: { providerMessageId: { $exists: true } } }
    );
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
