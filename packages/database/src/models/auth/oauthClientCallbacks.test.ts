import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { withTransaction } from '@bike4mind/db-core';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/common';
import { createMongoReplSet, settleAutoIndexBuilds } from '../../__test__/createMongoServer';
import { OAuthClientModel } from './OAuthClientModel';
import { getOAuthCallbackPresence, mutateOAuthCallbackMembership } from './oauthClientAdmin';

let replSet: Awaited<ReturnType<typeof createMongoReplSet>>;
const clientId = 'b4m_sample_1234abcd';
const callbackUri = 'https://sample-pr-340.apps.example.test/api/auth/callback/provider';
const baseUri = 'https://app.example.test/callback';
const seed = (redirectUris = [baseUri]) =>
  OAuthClientModel.create({
    clientId,
    name: 'Sample',
    clientSecretHash: 'synthetic-hash',
    redirectUris,
    allowedScopes: ['openid', 'profile'],
    clientType: 'relying-party',
    tokenEndpointAuthMethod: 'client_secret_post',
    isActive: true,
    federatedIdp: {
      issuer: 'https://issuer.example.test',
      audience: clientId,
      subjectSource: 'sub',
      jwksUri: 'https://issuer.example.test/jwks',
    },
  });
const mutate = (operation: 'put' | 'delete') =>
  withTransaction(session => mutateOAuthCallbackMembership(clientId, callbackUri, operation, session));

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterEach(async () => {
  await OAuthClientModel.deleteMany({});
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

describe('narrow OAuth callback membership', () => {
  it('add_remove_preserve_other_client_fields', async () => {
    const legacy = 'http://legacy.example.test/old?state=kept';
    const doc = await seed([baseUri, legacy]);
    const before = await OAuthClientModel.findById(doc._id).lean();
    expect(await mutate('put')).toEqual({ clientDbId: doc.id, clientId, present: true, changed: true });
    expect(await getOAuthCallbackPresence(clientId, callbackUri)).toBe(true);
    expect(await mutate('delete')).toEqual({ clientDbId: doc.id, clientId, present: false, changed: true });
    const after = await OAuthClientModel.findById(doc._id).lean();
    expect(after).toEqual({ ...before, updatedAt: after?.updatedAt });
    expect(Object.keys(await mutate('delete')).sort()).toEqual(['changed', 'clientDbId', 'clientId', 'present']);
  });

  it('permits an existing callback at twenty but refuses a new one', async () => {
    const uris = Array.from({ length: 19 }, (_, i) => `https://app${i}.example.test/callback`);
    await seed([...uris, callbackUri]);
    expect(await mutate('put')).toMatchObject({ changed: false, present: true });
    await OAuthClientModel.updateOne({ clientId }, { $set: { redirectUris: [...uris, baseUri] } });
    await expect(mutate('put')).rejects.toBeInstanceOf(ConflictError);
    expect(await getOAuthCallbackPresence(clientId, callbackUri)).toBe(false);
  });

  it('refuses last-entry deletion and malformed resulting lists', async () => {
    await seed([callbackUri]);
    await expect(mutate('delete')).rejects.toBeInstanceOf(ConflictError);
    await OAuthClientModel.updateOne({ clientId }, { $set: { redirectUris: [baseUri, baseUri] } });
    await expect(mutate('put')).rejects.toBeInstanceOf(ConflictError);
    expect((await OAuthClientModel.findOne({ clientId }).lean())?.redirectUris).toEqual([baseUri, baseUri]);
  });

  it('validates new URIs while preserving existing legacy values', async () => {
    await seed();
    await expect(
      withTransaction(session => mutateOAuthCallbackMembership(clientId, 'javascript:invalid', 'put', session))
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  it('requires an existing transaction', async () => {
    await seed();
    const session = await mongoose.startSession();
    try {
      await expect(mutateOAuthCallbackMembership(clientId, callbackUri, 'put', session)).rejects.toThrow();
    } finally {
      await session.endSession();
    }
    expect(await getOAuthCallbackPresence(clientId, callbackUri)).toBe(false);
  });

  it('inactive or missing exact clients never confirm absence', async () => {
    await expect(getOAuthCallbackPresence(clientId, callbackUri)).rejects.toBeInstanceOf(NotFoundError);
    await seed();
    await expect(getOAuthCallbackPresence(`${clientId}_other`, callbackUri)).rejects.toBeInstanceOf(NotFoundError);
    await OAuthClientModel.updateOne({ clientId }, { $set: { isActive: false } });
    await expect(getOAuthCallbackPresence(clientId, callbackUri)).rejects.toBeInstanceOf(NotFoundError);
    await expect(mutate('delete')).rejects.toBeInstanceOf(NotFoundError);
  });
});
