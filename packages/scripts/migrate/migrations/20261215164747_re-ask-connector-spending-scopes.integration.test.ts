import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { OAuthGrantModel, OAuthRefreshTokenModel } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import migration from './20261215164747_re-ask-connector-spending-scopes';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await OAuthGrantModel.collection.deleteMany({});
  await OAuthRefreshTokenModel.collection.deleteMany({});
});

const CLIENT = 'https://host.example/client.json';
const seedGrant = (userId: string, scopes: string[], extra: Record<string, unknown> = {}) =>
  OAuthGrantModel.create({ userId, clientId: CLIENT, scopes, source: 'mcp-connector', ...extra });
const seedFamily = (familyId: string, userId: string, scopes: string[], extra: Record<string, unknown> = {}) =>
  OAuthRefreshTokenModel.create({
    familyId,
    userId,
    clientId: CLIENT,
    scopes,
    tokenHash: 'hash',
    expiresAt: new Date(Date.now() + 86_400_000),
    ...extra,
  });
const grantScopes = async (userId: string) => (await OAuthGrantModel.findOne({ userId }).lean())?.scopes;
const familyScopes = async (familyId: string) => (await OAuthRefreshTokenModel.findOne({ familyId }).lean())?.scopes;

describe('re-ask connector spending scopes migration', () => {
  it('narrows an uncapped connector grant and its tokens to the same scopes, keeping its approval time', async () => {
    const before = await seedGrant('u1', ['me:read', 'ai:chat', 'ai:generate', 'bob:run']);
    await seedFamily('f1', 'u1', ['me:read', 'ai:chat', 'bob:run']);

    await migration.up();
    await migration.up();

    expect(await grantScopes('u1')).toEqual(['me:read']);
    expect(await familyScopes('f1')).toEqual(['me:read']);
    expect((await OAuthGrantModel.findOne({ userId: 'u1' }).lean())?.updatedAt).toEqual(before.updatedAt);
  });

  it('leaves a token with only spending scopes uncovered by its grant, so the host signs in again', async () => {
    await seedGrant('u1', ['me:read', 'ai:chat']);
    await seedFamily('only-spending', 'u1', ['ai:chat']);

    await migration.up();

    expect(await grantScopes('u1')).toEqual(['me:read']);
    expect(await familyScopes('only-spending')).toEqual(['ai:chat']);
  });

  it('leaves a capped connector and its tokens alone', async () => {
    await seedGrant('u1', ['me:read', 'ai:chat'], { monthlySpendCap: 500 });
    await seedFamily('f1', 'u1', ['me:read', 'ai:chat']);

    await migration.up();

    expect(await grantScopes('u1')).toEqual(['me:read', 'ai:chat']);
    expect(await familyScopes('f1')).toEqual(['me:read', 'ai:chat']);
  });

  it('leaves other apps, and the tokens of other users, alone', async () => {
    await seedGrant('app-user', ['openid', 'ai:chat'], { source: 'authorize' });
    await seedFamily('app', 'app-user', ['openid', 'ai:chat']);
    await seedGrant('u1', ['me:read', 'ai:chat']);

    await migration.up();

    expect(await grantScopes('app-user')).toEqual(['openid', 'ai:chat']);
    expect(await familyScopes('app')).toEqual(['openid', 'ai:chat']);
  });

  it('finishes a run that stopped between the tokens and the grant', async () => {
    await seedGrant('u1', ['me:read', 'ai:chat']);
    await seedFamily('f1', 'u1', ['me:read']);

    await migration.up();

    expect(await grantScopes('u1')).toEqual(['me:read']);
  });
});
