import { AdminAiAttemptModel } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Build the `admin_ai_attempt_actor` index, which serves the admin assistant spend-by-admin read on the
 * AI operations page. Builds only that index, not the model's other declared ones, so an environment
 * whose existing indexes differ from the schema cannot fail the deploy on a conflict.
 */
const migration: MigrationFile = {
  id: 20261204023840,
  name: 'ensure admin AI attempt actor index',
  rerunSafe: 'createIndex is a no-op for an identical index that already exists.',

  up: async () => {
    const spec = AdminAiAttemptModel.schema.indexes().find(([, options]) => options?.name === 'admin_ai_attempt_actor');
    if (!spec) {
      throw new Error(
        'AdminAiAttempt declares no admin_ai_attempt_actor index; this migration no longer matches its schema'
      );
    }
    // mongoose and the driver type index keys and options differently; the values are the same.
    type CreateIndexArgs = Parameters<typeof AdminAiAttemptModel.collection.createIndex>;
    await AdminAiAttemptModel.collection.createIndex(spec[0] as CreateIndexArgs[0], spec[1] as CreateIndexArgs[1]);
  },

  down: async () => {
    // Indexes are additive; dropping this one would put the spend read on a collection scan.
  },
};

export default migration;
