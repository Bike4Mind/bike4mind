import mongoose from 'mongoose';
import { mailboxKeyOf, User } from '@bike4mind/database';
import { type MigrationFile } from './index';

const INDEX_NAME = 'user_mailboxKey';
const BATCH_SIZE = 1000;

type UserRow = { _id: mongoose.Types.ObjectId; email?: string | null };

/**
 * Backfill users.mailboxKey (mailboxKeyOf(email), see UserRepository.findSameMailboxPeers) for accounts
 * created before the user model kept it in step, then build its index. Runs on the raw collection so
 * accounts flagged deletedAt are keyed too. Accounts with no usable email are left without a key.
 */
const migration: MigrationFile = {
  id: 20261215031926,
  name: 'backfill user mailbox key',
  rerunSafe:
    'Only accounts with an email and no mailboxKey are read, the key is a pure function of the email, and createIndex is a no-op when the index already exists.',

  up: async () => {
    const users = User.db.collection<UserRow>(User.collection.collectionName);
    const cursor = users.find(
      { email: { $type: 'string' }, mailboxKey: { $exists: false } },
      { projection: { email: 1 } }
    );
    let batch: mongoose.mongo.AnyBulkWriteOperation<UserRow>[] = [];
    let keyed = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      await users.bulkWrite(batch, { ordered: false });
      keyed += batch.length;
      batch = [];
    };
    for await (const row of cursor) {
      const key = mailboxKeyOf(row.email);
      if (!key) continue;
      batch.push({ updateOne: { filter: { _id: row._id, email: row.email }, update: { $set: { mailboxKey: key } } } });
      if (batch.length >= BATCH_SIZE) await flush();
    }
    await flush();
    await User.collection.createIndex(
      { mailboxKey: 1 },
      { partialFilterExpression: { mailboxKey: { $type: 'string' } }, name: INDEX_NAME }
    );
    console.log(`Keyed the mailbox of ${keyed} account(s)`);
  },

  // The key and its index are additive; removing them is a deliberate forward migration.
  down: async () => {},
};

export default migration;
