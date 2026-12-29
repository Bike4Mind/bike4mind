import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTransaction } from '@bike4mind/db-core';
import { newSignupGrant, type INetworkMeta } from '@bike4mind/common';
import { userService } from '@bike4mind/services';
import {
  AdminSettings,
  CreditLot,
  CreditTransaction,
  TorExitListModel,
  User,
  adminSettingsRepository,
  creditTransactionRepository,
  findSignupUsernames,
  mongoose,
  torExitListRepository,
  userRepository,
} from '@bike4mind/database';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';

vi.mock('@bike4mind/server-utils/auth/signupProtection', () => ({ signupProtection: undefined }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { JWT_SECRET: 'synthetic-secret' } }));

import { createSignupGrantRiskCollector } from '@bike4mind/server-utils/auth/signupGrantRisk';
import { isSignupNetworkOverLimit } from '@bike4mind/server-utils/auth/signupNetworkLimits';
import { releaseRiskReviewedSignupGrant } from './riskReviewGrantRelease';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const EXIT_IP = '192.0.2.10';
const HOME_IP = '198.51.100.20';
const HOUR_MS = 60 * 60 * 1000;
const network = (ip: string, overrides: Partial<INetworkMeta> = {}) =>
  ({ ip, asn: 64500, isDatacenter: false, ...overrides }) as INetworkMeta;

const rule = (signal: string, threshold: number) => ({
  signal,
  comparison: signal.endsWith('Signups') ? 'gte' : 'eq',
  threshold,
  weight: 4,
  missing: 'score',
  missingWeight: 0,
});
const POLICY = {
  enabled: true,
  version: 'synthetic',
  reducedAt: 4,
  reviewAt: 8,
  reducedFraction: 0.1,
  rules: [rule('torExit', 1), rule('usernamePatternSignups', 3)],
};

const config: Record<string, string> = {};
const adminSettings = {
  findBySettingName: async (key: string) => (key in config ? { settingValue: config[key] } : null),
} as unknown as Parameters<typeof newSignupGrant>[0];

let server: Awaited<ReturnType<typeof createMongoReplSet>>;
beforeAll(async () => {
  server = await createMongoReplSet();
  mongoose.set('transactionAsyncLocalStorage', true);
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  for (const model of [User, CreditTransaction, CreditLot, AdminSettings, TorExitListModel])
    await model.createCollection();
  await CreditTransaction.collection.createIndex({ transactionId: 1 }, { unique: true, sparse: true });
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  Object.assign(config, {
    signupGrantInitialCredits: '1000',
    signupGrantDripCap: '0',
    signupGrantRiskPolicy: JSON.stringify(POLICY),
  });
  for (const model of [User, CreditTransaction, CreditLot, AdminSettings, TorExitListModel])
    await model.collection.deleteMany({});
  await AdminSettings.insertMany([
    { settingName: 'signupGrantSignupPoolDaily', settingValue: '1000000000' },
    { settingName: 'signupGrantTricklePoolDaily', settingValue: '1000000000' },
  ]);
  await torExitListRepository.replace([EXIT_IP], new Date());
});

let sequence = 0;
/** Creates a verified account and runs the grant for it, as a signup from `from` does. */
async function signUp(username: string, email: string, from: INetworkMeta) {
  sequence += 1;
  const user = await User.create({
    username,
    name: 'Synthetic User',
    email: email.replace('@', `.${sequence}@`),
    emailVerified: true,
    signupGrant: await newSignupGrant(adminSettings),
  });
  await grant(user.id, from);
  return user.id as string;
}
const grant = (userId: string, from: INetworkMeta) =>
  userService.grantFreeCredits(
    { id: userId },
    {
      db: { users: userRepository, creditTransactions: creditTransactionRepository, adminSettings },
      reason: 'synthetic signup',
      collectRiskSignals: createSignupGrantRiskCollector(from),
    }
  );
const read = async (userId: string) => (await User.findById(userId).lean())!;
const release = (userId: string) =>
  releaseRiskReviewedSignupGrant(userId, { reason: 'Looks legitimate', audit: async () => undefined });

async function expectHeld(userId: string, reasons: string[]) {
  const user = await read(userId);
  expect(user.currentCredits ?? 0).toBe(0);
  expect(user.signupGrantAssessment).toMatchObject({ band: 'review', status: 'evaluated', reasons });
  expect(user.riskScore?.reviewState).toBe('pending');
}

describe('signup grant under the exit list and username pattern signals', () => {
  /** Three earlier signups on one username pattern, so the next one reaches the count rule. */
  async function seedPattern() {
    const first = await signUp('drift719345', 'a@one.example', network(HOME_IP));
    await signUp('drift775018', 'b@two.example', network(HOME_IP));
    await signUp('Drift_900200', 'c@three.example', network(HOME_IP));
    await User.updateOne({ _id: first }, { $set: { isBanned: true } });
    expect((await read(first)).currentCredits).toBe(1000);
  }

  async function expectReduced(userId: string, reasons: string[]) {
    const user = await read(userId);
    expect(user.currentCredits).toBe(100);
    expect(user.signupGrantAssessment).toMatchObject({ band: 'reduced', status: 'evaluated', reasons });
    expect(user.riskScore?.reviewState ?? 'none').toBe('none');
  }

  it('pays the reduced amount at once for a signup from an exit, and only once', async () => {
    const userId = await signUp('ada', 'ada@example.test', network(EXIT_IP));
    await expectReduced(userId, ['torExit']);
    await grant(userId, network(EXIT_IP));
    await expectReduced(userId, ['torExit']);
  });

  it('pays the reduced amount to the fourth signup on a pattern, across domains and suspended accounts', async () => {
    await seedPattern();
    const fourth = await signUp('drift555123', 'd@four.example', network(HOME_IP));
    await expectReduced(fourth, ['usernamePatternSignups']);
    expect((await read(fourth)).signupGrantAssessment?.signals).toMatchObject({ usernamePatternSignups: 3 });
  });

  it('holds a signup with both signals, pays it once on admin release and never again on retry', async () => {
    await seedPattern();
    const userId = await signUp('drift555123', 'd@four.example', network(EXIT_IP));
    await expectHeld(userId, ['torExit', 'usernamePatternSignups']);
    await grant(userId, network(EXIT_IP));
    await expectHeld(userId, ['torExit', 'usernamePatternSignups']);

    expect(await release(userId)).toBe(1000);
    expect(await release(userId)).toBe(0);
    await grant(userId, network(EXIT_IP));
    expect((await read(userId)).currentCredits).toBe(1000);
    expect(await CreditTransaction.countDocuments({ ownerId: userId })).toBe(1);
  });

  it('unlocks the rest of a reduced grant through a verification unlock', async () => {
    config.signupGrantDripCap = '2000';
    const userId = await signUp('ada', 'ada@example.test', network(EXIT_IP));
    await expectReduced(userId, ['torExit']);
    const unlock = () =>
      userService.unlockSignupGrant(userId, 'activity', {
        db: { users: userRepository, creditTransactions: creditTransactionRepository, adminSettings },
        reason: 'synthetic unlock',
        validators: { activity: async () => true },
      });
    expect((await unlock()).creditsGranted).toBe(2900);
    expect((await unlock()).creditsGranted).toBe(0);
    expect((await read(userId)).currentCredits).toBe(3000);
  });

  it('pays in full when the exit list is stale or missing', async () => {
    await torExitListRepository.replace([EXIT_IP], new Date(Date.now() - 25 * HOUR_MS));
    const stale = await signUp('ada', 'ada@example.test', network(EXIT_IP));
    await TorExitListModel.collection.deleteMany({});
    const missing = await signUp('ben', 'ben@example.test', network(EXIT_IP));
    for (const userId of [stale, missing]) {
      const user = await read(userId);
      expect(user.currentCredits).toBe(1000);
      expect(user.signupGrantAssessment).toMatchObject({ band: 'full', missing: ['torExit'] });
    }
  });

  it('only records the signals while the policy does not score them', async () => {
    config.signupGrantRiskPolicy = JSON.stringify({ enabled: false });
    const userId = await signUp('ada', 'ada@example.test', network(EXIT_IP));
    const user = await read(userId);
    expect(user.currentCredits).toBe(1000);
    expect(user.signupGrantAssessment).toMatchObject({
      status: 'disabled',
      signals: { torExit: true, usernamePatternSignups: 0 },
    });
  });

  it('commits the caller transaction when a username read inside it fails on the server', async () => {
    const userId = await signUp('ada', 'ada@example.test', network(HOME_IP));
    await withTransaction(async () => {
      await User.updateOne({ _id: userId }, { $set: { name: 'Committed' } });
      // The server refuses a pattern this long, which would abort the transaction had the read joined it.
      await expect(
        findSignupUsernames({
          prefix: 'z'.repeat(40_000),
          excludeUserId: userId,
          since: new Date(0),
          until: new Date(),
          maxRows: 10,
        })
      ).rejects.toThrow();
    });
    expect((await read(userId)).name).toBe('Committed');
  });

  it('holds accounts with both signals, reduces those with one and pays ordinary signups in full', async () => {
    const group: string[] = [];
    for (let i = 0; i < 6; i++)
      group.push(await signUp(`stone${775100 + i * 37}`, `x@relay${i}.example`, network(EXIT_IP)));
    const people = [
      await signUp('ada.marsh', 'ada@example.test', network(HOME_IP)),
      await signUp('ben1987', 'ben@example.test', network('198.51.100.21')),
      await signUp('cleo', 'cleo@vpn-user.example', network('203.0.113.30', { isDatacenter: true, wafAnonIp: true })),
      await signUp('dana_k', 'k3x9q@privaterelay.appleid.com', network('198.51.100.22')),
    ];
    // The count covers earlier signups only, so the pattern signal starts with the fourth.
    const bands = [];
    for (const userId of group) bands.push((await read(userId)).signupGrantAssessment?.band);
    expect(bands).toEqual(['reduced', 'reduced', 'reduced', 'review', 'review', 'review']);
    for (const userId of people) expect((await read(userId)).currentCredits).toBe(1000);
  });
});

describe('refuseTorSignups against a stored list', () => {
  const warn = { warn: vi.fn() };
  it('refuses only a listed address, only while on and only from a fresh list', async () => {
    expect(await isSignupNetworkOverLimit(network(EXIT_IP), warn)).toBe(false);
    await adminSettingsRepository.create({ settingName: 'refuseTorSignups', settingValue: 'true' });
    expect(await isSignupNetworkOverLimit(network(EXIT_IP), warn)).toBe(true);
    expect(await isSignupNetworkOverLimit(network(HOME_IP), warn)).toBe(false);
    expect(await isSignupNetworkOverLimit(network('2001:db8::1'), warn)).toBe(false);
    await torExitListRepository.replace([EXIT_IP], new Date(Date.now() - 25 * HOUR_MS));
    expect(await isSignupNetworkOverLimit(network(EXIT_IP), warn)).toBe(false);
  });
});
