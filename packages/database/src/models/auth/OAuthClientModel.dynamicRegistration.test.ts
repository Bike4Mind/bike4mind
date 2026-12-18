import { describe, expect, it } from 'vitest';
import { OAuthClientModel, oauthClientRepository } from './OAuthClientModel';
import { setupMongoTest } from '../../__test__/utils';

setupMongoTest();

const register = (overrides: Partial<Parameters<typeof oauthClientRepository.createDynamicConnector>[0]> = {}) =>
  oauthClientRepository.createDynamicConnector({
    name: 'Cursor',
    redirectUris: ['cursor://anysphere.cursor-mcp/oauth/callback'],
    verified: true,
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  });

describe('OAuthClient dynamic registration', () => {
  it('declares a TTL index on registrationExpiresAt', () => {
    const ttl = OAuthClientModel.schema.indexes().find(([keys]) => 'registrationExpiresAt' in keys);
    expect(ttl).toEqual([{ registrationExpiresAt: 1 }, expect.objectContaining({ expireAfterSeconds: 0 })]);
  });

  it('stores a public mcp-connector client with a random id and the verification flag', async () => {
    const a = await register({ verified: false });
    const b = await register();
    expect(a.clientId).toMatch(/^mcp_[A-Za-z0-9_-]{22}$/);
    expect(a.clientId).not.toBe(b.clientId);
    expect(a).toMatchObject({
      clientType: 'mcp-connector',
      tokenEndpointAuthMethod: 'none',
      allowedScopes: [],
      registrationVerified: false,
      isActive: true,
    });
    expect(b.registrationVerified).toBe(true);
    expect(await oauthClientRepository.findByClientId(a.clientId)).not.toBeNull();
  });

  it('markRegistrationUsed removes the expiry and leaves other clients alone', async () => {
    const used = await register();
    const unused = await register();
    await OAuthClientModel.create({
      clientId: 'admin-made',
      clientSecretHash: 'x',
      name: 'Admin',
      redirectUris: ['https://a.test/cb'],
    });

    await oauthClientRepository.markRegistrationUsed(used.clientId);
    await oauthClientRepository.markRegistrationUsed(used.clientId);
    await oauthClientRepository.markRegistrationUsed('admin-made');

    expect((await OAuthClientModel.findOne({ clientId: used.clientId }).lean())?.registrationExpiresAt).toBeUndefined();
    expect(
      (await OAuthClientModel.findOne({ clientId: unused.clientId }).lean())?.registrationExpiresAt
    ).toBeInstanceOf(Date);
    const admin = await OAuthClientModel.findOne({ clientId: 'admin-made' }).lean();
    expect(admin?.registrationExpiresAt).toBeUndefined();
    expect(admin?.registrationVerified).toBeUndefined();
  });
});
