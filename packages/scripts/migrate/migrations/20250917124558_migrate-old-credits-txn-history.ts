import { CreditTransaction, safeDropIndex } from '@bike4mind/database';
import { type MigrationFile } from './index';

const migration: MigrationFile = {
  id: 20250917124558,
  name: 'migrate old credits txn history',

  up: async () => {
    // A database built after the schema dropped this index never had it. The DatabaseMigrator builds the
    // replacement after the migrations run.
    await safeDropIndex(CreditTransaction.collection, 'stripePaymentIntentId_1');

    // Backfill 'type' as 'purchase' for old transactions that lack it.
    const result = await CreditTransaction.updateMany({ type: { $exists: false } }, { $set: { type: 'purchase' } });
    console.log(`Migration completed: Updated ${result.modifiedCount} credit transactions with type 'purchase'`);
  },

  down: async () => {},
};

export default migration;
