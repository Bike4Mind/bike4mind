import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthStrategy } from '@bike4mind/common';
import { mongoose, TorExitListModel, torExitListRepository, User } from '@bike4mind/database';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';

vi.mock('./openRegistration', () => ({ isOpenRegistrationAllowed: async () => true }));
vi.mock('@server/analytics/funnel', () => ({ emitEmailVerifiedFunnelEvents: vi.fn() }));

import { selfServeVerifyCallback } from './verifyCallback';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const EXIT_IP = '203.0.113.9';
const HOME_IP = '198.51.100.7';

let server: Awaited<ReturnType<typeof createMongoReplSet>>;
beforeAll(async () => {
  server = await createMongoReplSet();
  mongoose.set('transactionAsyncLocalStorage', true);
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  for (const model of [User, TorExitListModel]) await model.createCollection();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  for (const model of [User, TorExitListModel]) await model.collection.deleteMany({});
});

/** A first OAuth login from `ip`, through the callback the self-serve strategies use; returns the stored account. */
async function signUp(ip: string) {
  const req = { headers: { 'cloudfront-viewer-address': `${ip}:4444`, 'cloudfront-viewer-asn': '64500' } };
  const profile = {
    id: 'synthetic-sub',
    displayName: 'Synthetic Person',
    emails: [{ value: 'person@example.test', verified: true }],
  };
  await new Promise<void>((resolve, reject) => {
    const done = (error: unknown, user?: unknown, info?: unknown) =>
      error || !user ? reject(error ?? new Error(JSON.stringify(info))) : resolve();
    void selfServeVerifyCallback(AuthStrategy.Google)(req, 'access-tok', 'refresh-tok', profile, done);
  });
  return User.collection.findOne({ email: 'person@example.test' });
}

describe('signup network stored for an OAuth signup', () => {
  it.each([
    ['true for a listed address', EXIT_IP, true],
    ['false for an address that is not listed', HOME_IP, false],
  ])('stores isTorExit %s', async (_label, ip, expected) => {
    await torExitListRepository.replace([EXIT_IP], new Date());
    expect((await signUp(ip))?.signupMeta).toMatchObject({ ip, isTorExit: expected });
  });

  it('stores null when there is no current list', async () => {
    expect((await signUp(EXIT_IP))?.signupMeta).toMatchObject({ ip: EXIT_IP, isTorExit: null });
  });
});
