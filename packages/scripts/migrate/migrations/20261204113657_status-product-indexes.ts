import { StatusProduct } from '@bike4mind/database';
import { type MigrationFile } from './index';

/** Awaits the statusProducts index builds, so the unique key and slug constraints exist before anything writes. */
const migration: MigrationFile = {
  id: 20261204113657,
  name: 'status-product-indexes',
  rerunSafe: 'createIndexes skips an index that already exists, so a rerun only builds the ones still missing.',

  up: async () => {
    await StatusProduct.createIndexes();
  },

  down: async () => {
    // Indexes are additive; dropping the unique ones would let duplicate rows in.
  },
};

export default migration;
