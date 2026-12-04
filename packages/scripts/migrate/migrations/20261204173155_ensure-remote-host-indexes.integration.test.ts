import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { RemoteHostModel, RevokedRemoteDeviceModel } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';

vi.mock('../../utils/config', () => ({ Config: {} }));

import migration from './20261204173155_ensure-remote-host-indexes';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await RemoteHostModel.init();
  await RevokedRemoteDeviceModel.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

const indexNamed = async (collection: mongoose.Collection, name: string) =>
  (await collection.indexes()).find(index => index.name === name);

describe('ensure-remote-host-indexes migration (real DB)', () => {
  it('builds both unique indexes, and runs again without error', async () => {
    await RemoteHostModel.collection.dropIndexes();
    await RevokedRemoteDeviceModel.collection.dropIndexes();
    expect(await indexNamed(RemoteHostModel.collection, 'userId_1_hostId_1')).toBeUndefined();
    expect(await indexNamed(RevokedRemoteDeviceModel.collection, 'userId_1_deviceId_1')).toBeUndefined();

    await migration.up();
    await migration.up();

    expect(await indexNamed(RemoteHostModel.collection, 'userId_1_hostId_1')).toMatchObject({ unique: true });
    expect(await indexNamed(RevokedRemoteDeviceModel.collection, 'userId_1_deviceId_1')).toMatchObject({
      unique: true,
    });
  });
});
