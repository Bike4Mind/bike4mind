import { RemoteHostModel, RevokedRemoteDeviceModel } from '@bike4mind/database';
import { type MigrationFile } from './index';

/**
 * Build the remote-access indexes: RemoteHost's unique { userId, hostId } (one row per machine per
 * account, which the register upsert relies on) and RevokedRemoteDevice's unique { userId, deviceId }
 * (the relay ticket deny list). `autoIndex` is off in deployed environments, so the schema
 * declarations alone never build them.
 */
const migration: MigrationFile = {
  id: 20261204173155,
  name: 'ensure remote host indexes',
  rerunSafe: 'createIndexes is a no-op for indexes that already exist, and both collections are new.',

  up: async () => {
    await RemoteHostModel.createIndexes();
    await RevokedRemoteDeviceModel.createIndexes();
  },

  down: async () => {
    // Indexes are additive; removal, if ever wanted, is a deliberate forward migration.
  },
};

export default migration;
