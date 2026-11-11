import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../../__test__/createMongoServer';
import { UserApiKey } from '../UserApiKeyModel';
import { ApiKeyScope } from '@bike4mind/common';
let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
afterEach(async () => {
  await UserApiKey.deleteMany({});
});
const base = {
  userId: 'owner',
  name: 'callback',
  keyDigest: 'a'.repeat(64),
  keyPrefix: 'b4m_live_callback',
  scopes: [ApiKeyScope.OAUTH_CALLBACKS_WRITE],
  metadata: { createdFrom: 'dashboard' as const },
};
describe('callback binding persistence', () => {
  it('binding_is_immutable across saves, set and unset updates', async () => {
    const key = await UserApiKey.create({ ...base, oauthCallbackClientId: 'b4m_sample_1234abcd' });
    const loaded = await UserApiKey.findById(key.id);
    expect(loaded?.toJSON()).toMatchObject({ oauthCallbackClientId: 'b4m_sample_1234abcd' });
    loaded!.oauthCallbackClientId = 'b4m_other_1234abcd';
    await loaded!.save();
    await UserApiKey.updateOne(
      { _id: key.id },
      { $set: { oauthCallbackClientId: 'b4m_other_1234abcd', name: 'renamed' } }
    );
    await UserApiKey.updateOne({ _id: key.id }, { $unset: { oauthCallbackClientId: 1 } });
    expect(await UserApiKey.findById(key.id)).toMatchObject({
      oauthCallbackClientId: 'b4m_sample_1234abcd',
      name: 'renamed',
    });
  });
  it('does not materialize or add a binding on existing ordinary keys', async () => {
    const key = await UserApiKey.create({
      ...base,
      keyPrefix: 'b4m_live_ordinary',
      scopes: [ApiKeyScope.READ_NOTEBOOKS],
    });
    expect(key.oauthCallbackClientId).toBeUndefined();
    await UserApiKey.updateOne({ _id: key.id }, { $set: { oauthCallbackClientId: 'b4m_sample_1234abcd' } });
    expect((await UserApiKey.findById(key.id))?.oauthCallbackClientId).toBeUndefined();
  });
});
