import { Quest } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Build the partial unique `sessionId_realtimeVoiceTurn` index on quests, which keeps one row per realtime
 * voice call exchange. The partial filter keeps it to those rows, but the build still reads every quest, and
 * autoIndex would run it on a request path.
 *
 * Builds only that index, not the model's other declared ones: an environment's existing index can differ
 * from the schema, and the resulting conflict would fail the deploy.
 */
const migration: MigrationFile = {
  id: 20261214093223,
  name: 'ensure quest realtime voice turn index',
  rerunSafe: 'createIndex is a no-op for an identical index that already exists.',

  up: async () => {
    const spec = Quest.schema.indexes().find(([, options]) => options?.name === 'sessionId_realtimeVoiceTurn');
    if (!spec)
      throw new Error(
        'Quest declares no sessionId_realtimeVoiceTurn index; this migration no longer matches its schema'
      );
    // mongoose and the driver type index keys and options differently; the values are the same.
    type CreateIndexArgs = Parameters<typeof Quest.collection.createIndex>;
    await Quest.collection.createIndex(spec[0] as CreateIndexArgs[0], spec[1] as CreateIndexArgs[1]);
  },

  down: async () => {
    // Indexes are additive; the upsert retries a lost insert with or without it.
  },
};

export default migration;
