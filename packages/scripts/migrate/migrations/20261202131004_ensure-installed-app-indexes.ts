import type { Model } from 'mongoose';
import { InstalledAppBundleModel, InstalledAppModel } from '@bike4mind/database';
import { type MigrationFile } from './index';

/** Creates every index the model's schema declares, with the schema's own names and options. */
async function ensureSchemaIndexes<T>(target: Model<T>): Promise<void> {
  for (const [fields, options] of target.schema.indexes()) {
    type Args = Parameters<typeof target.collection.createIndex>;
    await target.collection.createIndex(fields as Args[0], options as Args[1]);
  }
}

const migration: MigrationFile = {
  id: 20261202131004,
  name: 'ensure installed app indexes',
  rerunSafe:
    'createIndex is a no-op for an index that already exists with the same keys and options, and both collections are new, so no existing data can violate the unique indexes.',

  up: async () => {
    await ensureSchemaIndexes(InstalledAppModel);
    await ensureSchemaIndexes(InstalledAppBundleModel);
  },

  // Indexes are additive; dropping them would leave the unique install rule unenforced.
  down: async () => {},
};

export default migration;
