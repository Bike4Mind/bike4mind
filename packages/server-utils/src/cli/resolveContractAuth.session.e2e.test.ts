import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  ANDROID_OAUTH_CLIENT_ID,
  createCompletionContract,
  createSessionTurnContract,
  NATIVE_APP_OAUTH_CLIENT_IDS,
} from '@bike4mind/common';
import { AuthSessionModel, User, authSessionRepository } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import { CLI_ACCESS_DENIED_MESSAGE } from '../utils/apiKeyAccessGate';
import { resolveContractAuth } from './resolveContractAuth';

vi.mock('../utils/config', () => ({ Config: { JWT_SECRET: 'test-secret' } }));

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongoServer: MongoMemoryServer;
const HOUR = 3_600_000;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

// The developer tag satisfies the paid-access gate, so these cases isolate the session check.
const seedUser = (name: string) =>
  User.create({ name, username: name, email: `${name}@example.com`, aupAcceptedVersion: 'v1', tags: ['developer'] });

const seedSession = (sid: string, userId: string, fields: Record<string, unknown> = {}) =>
  AuthSessionModel.create({
    sid,
    userId,
    refreshTokenHash: `hash-${sid}`,
    createdVia: 'otc',
    lastUsedAt: new Date(),
    expiresAt: new Date(Date.now() + HOUR),
    ...fields,
  });

const bearer = (claims: Record<string, unknown>) => ({
  authorization: `Bearer ${jwt.sign({ typ: 'access', tokenVersion: 0, ...claims }, 'test-secret')}`,
});

const contracts = [
  ['session turns (jwtOnly)', createSessionTurnContract],
  ['completions (apiKeyOrJwt)', createCompletionContract],
] as const;

describe.each(contracts)('resolveContractAuth session liveness: %s', (_label, contract) => {
  it('accepts a live session, then rejects the same token once the session is revoked', async () => {
    const user = await seedUser('alice');
    await seedSession('sid-live', user.id);
    const headers = bearer({ id: user.id, sid: 'sid-live' });

    await expect(resolveContractAuth(headers, contract)).resolves.toMatchObject({ method: 'jwt', userId: user.id });

    await authSessionRepository.revokeBySid('sid-live');
    await expect(resolveContractAuth(headers, contract)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('rejects an expired session', async () => {
    const user = await seedUser('bob');
    await seedSession('sid-old', user.id, { expiresAt: new Date(Date.now() - 1000) });
    await expect(resolveContractAuth(bearer({ id: user.id, sid: 'sid-old' }), contract)).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it('rejects a session that belongs to another user', async () => {
    const user = await seedUser('carol');
    const other = await seedUser('dave');
    await seedSession('sid-other', other.id);
    await expect(resolveContractAuth(bearer({ id: user.id, sid: 'sid-other' }), contract)).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it('rejects an unknown sid', async () => {
    const user = await seedUser('erin');
    await expect(resolveContractAuth(bearer({ id: user.id, sid: 'sid-unknown' }), contract)).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it('still accepts a legacy token without a sid', async () => {
    const user = await seedUser('frank');
    await expect(resolveContractAuth(bearer({ id: user.id }), contract)).resolves.toMatchObject({
      method: 'jwt',
      userId: user.id,
    });
  });
});

describe('resolveContractAuth native app sessions on a free account', () => {
  const seedFreeUser = (name: string) =>
    User.create({ name, username: name, email: `${name}@example.com`, aupAcceptedVersion: 'v1' });

  it.each(NATIVE_APP_OAUTH_CLIENT_IDS)('admits %s only when the caller opts in', async clientId => {
    const user = await seedFreeUser('native');
    // Mirrors CREATED_VIA_BY_CLIENT_ID in apps/client/pages/api/oauth/token.ts: iOS clients get 'ios'.
    const createdVia = clientId === ANDROID_OAUTH_CLIENT_ID ? 'oauth-token' : 'ios';
    await seedSession('sid-native', user.id, { createdVia, clientId });
    const headers = bearer({ id: user.id, sid: 'sid-native' });

    await expect(
      resolveContractAuth(headers, createSessionTurnContract, { allowNativeAppSession: true })
    ).resolves.toMatchObject({ method: 'jwt', userId: user.id, user: { nativeAppSession: true } });
    await expect(resolveContractAuth(headers, createSessionTurnContract)).rejects.toMatchObject({
      statusCode: 403,
      message: CLI_ACCESS_DENIED_MESSAGE,
    });
  });

  it.each([
    ['a device-flow session', { createdVia: 'device', clientId: 'b4m-cli' }],
    ['a browser session', { createdVia: 'otc' }],
  ])('still refuses %s', async (_label, fields) => {
    const user = await seedFreeUser('other');
    await seedSession('sid-other', user.id, fields);
    await expect(
      resolveContractAuth(bearer({ id: user.id, sid: 'sid-other' }), createSessionTurnContract, {
        allowNativeAppSession: true,
      })
    ).rejects.toMatchObject({ statusCode: 403, message: CLI_ACCESS_DENIED_MESSAGE });
  });
});
