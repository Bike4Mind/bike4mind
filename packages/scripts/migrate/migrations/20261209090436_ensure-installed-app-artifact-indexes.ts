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
  id: 20261209090436,
  name: 'ensure installed app artifact indexes',
  rerunSafe:
    'createIndex is a no-op for an index that already exists with the same keys and options. Run again for the artifact_id indexes added after 20261202131004 ran.',

  up: async () => {
    await ensureSchemaIndexes(InstalledAppModel);
    await ensureSchemaIndexes(InstalledAppBundleModel);
  },

  // Indexes are additive; dropping them would leave artifact deletion scanning every install.
  down: async () => {},
};

export default migration;
