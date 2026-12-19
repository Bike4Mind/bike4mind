// @vitest-environment node
/**
 * Revoking a connector's grant from Settings (DELETE /api/oauth/grants/[clientId]) makes its next /mcp request fail,
 * on real Mongo: the access token, the refresh family and the grant are the real rows. The /mcp route's mapping of
 * that refusal to a 401 with the sign-in challenge is covered in index.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMocks } from 'node-mocks-http';
import { ApiKeyScope, UnauthorizedError } from '@bike4mind/common';
import { User } from '@bike4mind/database';
import { OAuthGrantModel, oauthGrantRepository } from '@bike4mind/database/models/auth/OAuthGrantModel';
import { OAuthRefreshTokenModel } from '@bike4mind/database/models/auth/OAuthRefreshTokenModel';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../packages/database/src/__test__/createMongoServer';

vi.mock('@server/middlewares/baseApi', () => {
  const chain: Record<string, unknown> = {};
  chain.delete = (handler: unknown) => Object.assign(chain, { handler });
  chain.patch = () => chain;
  return { baseApi: () => chain };
});
vi.mock('@server/utils/authAudit', () => ({ logAuthAudit: vi.fn() }));
// The paid-standing read is its own concern (connectorGrantAuth.test.ts); this test is about revocation.
vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  resolveApiKeyAccessTier: async () => 'full',
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));

import revokeRoute from '../../oauth/grants/[clientId]';
import { mintConnectorTokens } from '@server/auth/mcpConnector/tokenEndpoint';
import { resolveConnectorAccessToken } from '@server/auth/mcpConnector/accessToken';
import { connectorGrantAuth } from '@server/middlewares/connectorGrantAuth';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const CLIENT_ID = 'https://claude.example/client.json';
const SCOPES = [ApiKeyScope.ME_READ, ApiKeyScope.READ_NOTEBOOKS];
let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  vi.stubEnv('APP_URL', 'https://app.example.test');
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    OAuthGrantModel.deleteMany({}),
    OAuthRefreshTokenModel.collection.deleteMany({}),
  ]);
});

/** Runs the MCP route's connector auth step; resolves to whether the request got through. */
async function mcpAuth(token: string): Promise<{ admitted: boolean; error?: unknown }> {
  const { req } = createMocks({ method: 'POST', headers: { authorization: `Bearer ${token}` } });
  Object.assign(req, { logger: { warn: vi.fn() } });
  const next = vi.fn();
  try {
    await connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true })(
      req as never,
      { once: vi.fn() } as never,
      next
    );
    return { admitted: next.mock.calls.length > 0 };
  } catch (error) {
    return { admitted: false, error };
  }
}

describe('revoking a connector grant (real Mongo)', () => {
  it('makes the next /mcp request with the same access token fail', async () => {
    const user = await User.create({ name: 'Member', username: 'member', aupAcceptedVersion: 'v1' });
    await oauthGrantRepository.upsertGrant({
      userId: user.id,
      clientId: CLIENT_ID,
      scopes: SCOPES,
      source: 'mcp-connector',
      exposureCeiling: 'private',
      clientName: 'Claude',
    });
    const { accessToken } = await mintConnectorTokens({
      userId: user.id,
      clientId: CLIENT_ID,
      scopes: SCOPES,
      tokenVersion: user.tokenVersion ?? 0,
    });

    expect(await resolveConnectorAccessToken(accessToken)).toMatchObject({ ok: true });
    expect(await mcpAuth(accessToken)).toEqual({ admitted: true });

    const { req, res } = createMocks({ method: 'DELETE', query: { clientId: CLIENT_ID } });
    Object.assign(req, { user: { id: user.id }, logger: { info: vi.fn(), warn: vi.fn() } });
    const handler = (revokeRoute as unknown as { handler: (q: unknown, s: unknown) => Promise<unknown> }).handler;
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);

    expect(await resolveConnectorAccessToken(accessToken)).toEqual({ ok: false, reason: 'revoked' });
    const after = await mcpAuth(accessToken);
    expect(after.admitted).toBe(false);
    expect(after.error).toBeInstanceOf(UnauthorizedError);
  });
});
