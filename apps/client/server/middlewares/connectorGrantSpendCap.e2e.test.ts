// @vitest-environment node
/**
 * A connector grant's monthly spend cap, on real Mongo: connectorGrantAuth admits the token and names the grant as
 * `req.apiKeyInfo.keyId`, and the per-key meter seam (billing/keyMonthlySpendCap.ts) that every charge point calls
 * meters and caps that grant through the production repositories (keySpendMeterDb).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMocks } from 'node-mocks-http';
import { ApiKeyScope, getQuestErrorCode, monthlySpendPeriod } from '@bike4mind/common';
import { User } from '@bike4mind/database';
import { OAuthGrantModel, oauthGrantRepository } from '@bike4mind/database/models/auth/OAuthGrantModel';
import { OAuthRefreshTokenModel } from '@bike4mind/database/models/auth/OAuthRefreshTokenModel';
import { assertKeyMonthlySpendWithinCap, recordKeySpend } from '@bike4mind/services/billing/keyMonthlySpendCap';
import { keySpendMeterDb } from '@bike4mind/server-utils/billing/keySpendMeter';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

vi.mock('@server/utils/authAudit', () => ({ logAuthAudit: vi.fn() }));
// The paid-standing read is its own concern (connectorGrantAuth.test.ts); this test is about the spend cap.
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

import { mintConnectorTokens } from '@server/auth/mcpConnector/tokenEndpoint';
import { connectorGrantAuth } from '@server/middlewares/connectorGrantAuth';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const CLIENT_ID = 'https://claude.example/client.json';
const SCOPES = [ApiKeyScope.ME_READ, ApiKeyScope.AI_CHAT];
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

/** Runs connector auth for a credit-spending ai:chat route and returns the id the charge points receive. */
async function chargeId(token: string): Promise<string> {
  const { req } = createMocks({ method: 'POST', headers: { authorization: `Bearer ${token}` } });
  Object.assign(req, { logger: { warn: vi.fn() } });
  const next = vi.fn();
  await connectorGrantAuth({ requiredScopes: [ApiKeyScope.AI_CHAT], spendsCredits: true, acceptConnectorTokens: true })(
    req as never,
    { once: vi.fn() } as never,
    next
  );
  expect(next).toHaveBeenCalled();
  const keyId = (req as unknown as { apiKeyInfo?: { keyId?: string } }).apiKeyInfo?.keyId;
  if (!keyId) throw new Error('connector auth set no keyId');
  return keyId;
}

async function connect(monthlySpendCap?: number) {
  const user = await User.create({ name: 'Member', username: 'member', aupAcceptedVersion: 'v1' });
  await oauthGrantRepository.upsertGrant({
    userId: user.id,
    clientId: CLIENT_ID,
    scopes: SCOPES,
    source: 'mcp-connector',
    exposureCeiling: 'private',
    clientName: 'Claude',
    ...(monthlySpendCap !== undefined ? { monthlySpendCap } : {}),
  });
  const { accessToken } = await mintConnectorTokens({
    userId: user.id,
    clientId: CLIENT_ID,
    scopes: SCOPES,
    tokenVersion: user.tokenVersion ?? 0,
  });
  return { userId: user.id, keyId: await chargeId(accessToken) };
}

const refusalCode = async (promise: Promise<void>) =>
  promise.then(
    () => null,
    (error: unknown) => (error instanceof Error ? getQuestErrorCode(error) : 'not-an-error')
  );

describe('a connector grant spend cap (real Mongo)', () => {
  it('meters settled credits onto the grant and refuses the next request once the cap is reached', async () => {
    const { userId, keyId } = await connect(100);

    await expect(assertKeyMonthlySpendWithinCap(keyId, keySpendMeterDb)).resolves.toBeUndefined();
    await recordKeySpend(keyId, 60, keySpendMeterDb);
    await expect(assertKeyMonthlySpendWithinCap(keyId, keySpendMeterDb)).resolves.toBeUndefined();
    await recordKeySpend(keyId, 40, keySpendMeterDb);

    expect(await oauthGrantRepository.findSpendState(userId, CLIENT_ID)).toEqual({
      monthlySpendCap: 100,
      monthSpend: { period: monthlySpendPeriod(new Date()), credits: 100 },
    });
    expect(await refusalCode(assertKeyMonthlySpendWithinCap(keyId, keySpendMeterDb))).toBe('spend_cap_exceeded');
  });

  it('meters a grant with no cap without ever refusing it', async () => {
    const { userId, keyId } = await connect();

    await recordKeySpend(keyId, 5_000, keySpendMeterDb);
    await expect(assertKeyMonthlySpendWithinCap(keyId, keySpendMeterDb)).resolves.toBeUndefined();
    expect((await oauthGrantRepository.findSpendState(userId, CLIENT_ID))?.monthSpend?.credits).toBe(5_000);
  });

  it('lets a raised cap through again', async () => {
    const { userId, keyId } = await connect(10);
    await recordKeySpend(keyId, 10, keySpendMeterDb);
    expect(await refusalCode(assertKeyMonthlySpendWithinCap(keyId, keySpendMeterDb))).toBe('spend_cap_exceeded');

    await oauthGrantRepository.setMonthlySpendCap(userId, CLIENT_ID, 20);
    await expect(assertKeyMonthlySpendWithinCap(keyId, keySpendMeterDb)).resolves.toBeUndefined();
  });
});
