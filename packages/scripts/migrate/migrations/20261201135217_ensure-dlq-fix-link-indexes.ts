import { DlqFixLinkModel } from '@bike4mind/database';
import { type MigrationFile } from './index';

// The unique (queueLabel, signature) index keeps one fix per failure signature, and the TTL index
// expires links; build both here rather than trust autoIndex on a cold Lambda.
const migration: MigrationFile = {
  id: 20261201135217,
  name: 'ensure DLQ fix link uniqueness and retention indexes',
  rerunSafe: 'createIndexes skips indexes that already exist, so a rerun only builds what is missing.',

  up: async () => {
    await DlqFixLinkModel.createIndexes();
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
